import { searchWiki, type SearchWikiOptions } from "@/lib/search"
import { readFile } from "@/commands/fs"
import { logger, toErrorMessage } from "@/lib/utils"
import type { EmbeddingConfig } from "@/types/app-config"
import { loadSnapshot, listSnapshots } from "./chapter-ingest"
import { rankByBm25, tokenizeForBm25 } from "./bm25-ranking"
import {
  extractProjectNameFromPath,
  rankCanonMarkdownFallback,
  rerankCanonHitsScoped,
} from "./canon-scope-policy"
import { loadFtsIndex, searchFtsIndex, searchWikiFtsNative } from "./fts-index"
import type { RetrievalTraceEntry } from "./retrieval-trace"
import {
  RETRIEVAL_BUDGET_PATHS,
  getRetrievalBudgetLedger,
} from "./retrieval-budget"
import {
  SEARCH_SOURCE_TIMEOUT_MS,
  withTimeout,
} from "./retrieval-source-pipeline"
import type { DualLevelKeywords } from "./retrieval-confidence-gate"
import { resolveCanonQueryEmbedding, runVectorSearchShared } from "./vector-search-core"
import { collectGraphScoredSnippets } from "./graph-search-shared"
import { filterAuthoritative } from "./search-strategy"
import { searchCanonHybrid, type CanonSearchHit } from "./canon-graph-client"
import { logDegradation } from "./context-engine-gaps"
import type { NovelSearchParams, NovelSearchResult } from "./search-adapter"

/**
 * 64 号实施接线: 追加检索 trace 到 .niko-buddy/retrieval-traces.jsonl（每行一条）。
 * 静默失败（观测层不得影响主检索路径）。
 */
export async function appendRetrievalTraceQuietly(
  projectPath: string,
  trace: RetrievalTraceEntry,
): Promise<void> {
  try {
    const { readFile, writeFileAtomic } = await import("@/commands/fs")
    const filePath = `${projectPath}/.niko-buddy/retrieval-traces.jsonl`
    let existing = ""
    try {
      existing = await readFile(filePath)
    } catch (err) {
      logger.warn("Novel Search", "read existing retrieval trace failed (non-fatal)", { error: toErrorMessage(err) })
      existing = ""
    }
    const line = JSON.stringify(trace)
    await writeFileAtomic(filePath, existing ? `${existing.trimEnd()}\n${line}\n` : `${line}\n`)
  } catch (err) {
    logger.warn("Novel Search", "appendRetrievalTraceQuietly failed (non-fatal)", { error: toErrorMessage(err) })
  }
}

export async function runSearchBranch<T>(label: string, promise: Promise<T>): Promise<T> {
  // R0-d：延迟-成本预算账本接线（观测层，回退语义与迁移前逐字一致）。
  const startedAt = Date.now()
  const ledger = getRetrievalBudgetLedger()
  // 回退策略为路径级常量（返回空结果集，不携带调用级数据）——幂等登记。
  ledger.ensureRollback(RETRIEVAL_BUDGET_PATHS.searchBranch, () => [] as unknown[])
  try {
    return await withTimeout(promise, SEARCH_SOURCE_TIMEOUT_MS, label)
  } catch (err) {
    logger.error("Novel Search", `${label} error`, { error: toErrorMessage(err) })
    ledger.check(RETRIEVAL_BUDGET_PATHS.searchBranch, Date.now() - startedAt)
    return ledger.rollback<undefined, T>(RETRIEVAL_BUDGET_PATHS.searchBranch, undefined)
  }
}

function extractFtsSnippet(content: string, query: string): string {
  const clean = content.replace(/\r?\n+/g, " ").trim()
  if (!clean) return ""
  const terms = tokenizeForBm25(query).filter((t) => t.length >= 2)
  const lower = clean.toLowerCase()
  for (const term of terms) {
    const idx = lower.indexOf(term.toLowerCase())
    if (idx !== -1) {
      const start = Math.max(0, idx - 80)
      const end = Math.min(clean.length, idx + 220)
      return clean.slice(start, end)
    }
  }
  return clean.slice(0, 300)
}

export async function searchKeywordWithFtsFallback(
  pp: string,
  query: string,
  topK: number,
  branchLimit: number,
  authoritativeOnly: boolean,
  offlineMode?: boolean,
): Promise<NovelSearchResult[]> {
  try {
    const nativeHits = await searchWikiFtsNative(pp, query, branchLimit)
    if (nativeHits && nativeHits.length > 0) {
      const mappedNative: NovelSearchResult[] = nativeHits.map((hit) => ({
        type: "keyword",
        path: hit.path,
        title: hit.title,
        snippet: hit.snippet,
        relevance: hit.score,
      }))
      const scopedNative = authoritativeOnly ? filterAuthoritative(mappedNative) : mappedNative
      if (scopedNative.length > 0) {
        return scopedNative.slice(0, topK)
      }
    }
  } catch (err) {
    logger.warn("Novel Search", "native sqlite fts search fallback to json fts", { error: toErrorMessage(err) })
  }
  try {
    const ftsIndex = await loadFtsIndex(pp)
    if (ftsIndex) {
      const ftsHits = searchFtsIndex(ftsIndex, query, branchLimit)
      if (ftsHits.length > 0) {
        const mappedHits = await Promise.all(
          ftsHits.map(async (hit): Promise<NovelSearchResult | null> => {
            try {
              const content = await readFile(hit.path)
              return {
                type: "keyword",
                path: hit.path,
                title: hit.title,
                snippet: extractFtsSnippet(content, query),
                relevance: hit.score,
              }
            } catch (err) {
              logger.warn("Novel Search", "read FTS hit file failed", { path: hit.path, error: toErrorMessage(err) })
              return null
            }
          }),
        )
        const validHits = mappedHits.filter((item): item is NovelSearchResult => item !== null)
        const scopedFts = authoritativeOnly ? filterAuthoritative(validHits) : validHits
        if (scopedFts.length > 0) {
          return scopedFts.slice(0, topK)
        }
      }
    }
  } catch (err) {
    logger.warn("Novel Search", "json fts search fallback to searchWiki", { error: toErrorMessage(err) })
  }

  const wikiOptions: SearchWikiOptions = offlineMode !== undefined
    ? { includeVector: false, offlineMode }
    : { includeVector: false }
  const items = await searchWiki(pp, query, wikiOptions)
  // 54 号设计 ①: BM25 排序增强 (inkos/mem0 吸收)——只改顺序不改召回集,
  // RRF 融合输入不变形; 零分文档保持原序 (rankByBm25 稳定排序)。
  const bm25Order = rankByBm25(
    query,
    items.map((item) => ({ id: item.path, text: `${item.title ?? ""} ${item.snippet ?? ""}` })),
  )
  const byPath = new Map(items.map((item) => [item.path, item]))
  const ordered = bm25Order
    .map((r) => byPath.get(r.id))
    .filter((item): item is NonNullable<typeof item> => item !== undefined)
  const mapped: NovelSearchResult[] = ordered.map((item) => ({
    type: "keyword" as const,
    path: item.path,
    title: item.title,
    snippet: item.snippet ?? "",
    relevance: item.score ?? 0,
  }))
  const scoped = authoritativeOnly ? filterAuthoritative(mapped) : mapped
  return scoped.slice(0, topK)
}

/**
 * P1-IMP-14: 薄包装（签名零变化）—— 通道 B 向量分支，无相关性门控 + 逐条守卫。
 * 调用点 novelMixedSearch 一字未动；导出仅供 vector-search-parity.spec 与
 * context-engine 孪生对拍（生产调用方无需改用）。
 */
export async function runVectorSearch(
  pp: string,
  query: string,
  topK: number,
  embCfg?: EmbeddingConfig,
  offlineMode?: boolean,
): Promise<NovelSearchResult[]> {
  const hits = await runVectorSearchShared({ pp, query, limit: topK, embCfg, offlineMode, perItemGuard: true })
  return hits.map((hit) => ({
    type: "vector" as const,
    path: hit.path,
    title: hit.title,
    snippet: hit.snippet,
    relevance: hit.vr.score,
  }))
}

export async function runGraphSearch(
  pp: string,
  query: string,
  topK: number,
  dualLevel?: DualLevelKeywords,
): Promise<NovelSearchResult[]> {
  try {
    const { buildRetrievalGraph, getRelatedNodes } = await import("@/lib/graph-relevance")
    const graph = await buildRetrievalGraph(pp)
    if (graph.nodes.size === 0) return []

    const rawTokens = query
      .split(/[\s,，。！？、]+/)
      .filter(t => t.length >= 2)
    const dualTokens = (dualLevel?.ll_keywords ?? []).filter(t => t.length >= 2)
    const tokens = Array.from(new Set([...rawTokens, ...dualTokens]))

    const candidateNames = new Set(tokens)
    for (const [, node] of graph.nodes) {
      const nodeText = `${node.title} ${node.id}`.toLowerCase()
      for (const token of tokens) {
        if (nodeText.includes(token.toLowerCase())) {
          candidateNames.add(node.title)
          candidateNames.add(node.id)
        }
      }
    }

    // ISS-20260709-039 去孪生：候选扩展保留本通道口径（split 小写包含；检索侧为
    // tokenizeQuery + CORR-110 守卫——通道语义不同，刻意不收敛，见 graph-search-shared）。
    // matched 单遍扫描 + related 并行片段已收敛到共享核心（行为等价）。
    const scoredNodes = await collectGraphScoredSnippets(
      graph,
      Array.from(candidateNames),
      { getRelatedNodes, readFile },
    )
    return scoredNodes.slice(0, topK).map(n => ({
      type: "graph" as const,
      path: n.path,
      title: n.title,
      snippet: n.snippet,
      relevance: n.relevance,
    }))
  } catch (err) {
    logger.warn("Novel Search", "runGraphSearch fallback empty", { error: toErrorMessage(err) })
    return []
  }
}

export async function runRecentChapterSearch(
  pp: string,
  topK: number,
): Promise<NovelSearchResult[]> {
  try {
    // 仅召回正文章快照（过滤负数大纲快照与 0）
    const chapterNumbers = (await listSnapshots(pp)).filter((n) => n > 0)
    if (chapterNumbers.length === 0) return []

    const recentNumbers = chapterNumbers.slice(-topK).reverse()
    const items: NovelSearchResult[] = []

    for (const num of recentNumbers) {
      const snap = await loadSnapshot(pp, num)
      if (snap) {
        const paddedNum = String(num).padStart(3, "0")
        items.push({
          type: "recent_chapter",
          path: `${pp}/.novel/snapshots/${paddedNum}.snapshot.json`,
          title: `第${num}章`,
          snippet: snap.summary || snap.endingHook || "",
          relevance: 1,
        })
      }
    }
    return items
  } catch (err) {
    logger.warn("Novel Search", "runRecentChapterSearch fallback empty", { error: toErrorMessage(err) })
    return []
  }
}

export async function runCanonSearch(
  pp: string,
  query: string,
  params?: Pick<NovelSearchParams, "chapterNumber" | "embCfg" | "offlineMode" | "hardInjectProtected">,
): Promise<NovelSearchResult[]> {
  if (typeof searchCanonHybrid === "function") {
    const queryEmbedding = await resolveCanonQueryEmbedding(query, {
      offlineMode: params?.offlineMode,
      embeddingConfig: params?.embCfg,
      onError: (err) => logDegradation("canon query embedding failed, degrading to lexical search", err),
    })
    const hybridHits = await searchCanonHybrid(pp, query, {
      limit: 8,
      ...(typeof params?.chapterNumber === "number" && Number.isFinite(params.chapterNumber) && params.chapterNumber > 0
        ? { chapterMax: params.chapterNumber }
        : {}),
      ...(queryEmbedding ? { queryEmbedding } : {}),
    }).catch(
      (err: unknown): CanonSearchHit[] => {
        logger.warn("Novel Search", "[runCanonSearch] searchCanonHybrid failed, falling back to canon.md", {
          error: toErrorMessage(err),
        })
        return []
      },
    )
    if (Array.isArray(hybridHits) && hybridHits.length > 0) {
      const validHits = hybridHits.filter(
        (hit): hit is CanonSearchHit => hit !== null && typeof hit === "object",
      )
      if (validHits.length > 0) {
        const scopedHits = rerankCanonHitsScoped(query, validHits, {
          project: extractProjectNameFromPath(pp),
        })
        return scopedHits.map((hit, index) => ({
          type: "canon" as const,
          path: `${pp}/wiki/canon.md#${hit.kind || "canon"}:${hit.id || String(index)}`,
          title: hit.title || "正史规则",
          snippet: (typeof hit.snippet === "string" ? hit.snippet : "").slice(0, 300),
          relevance: Number.isFinite(hit.score) && hit.score > 0 ? hit.score : Math.max(0.1, 1 - index * 0.05),
        }))
      }
    }
  }

  const canonPath = `${pp}/wiki/canon.md`
  try {
    const content = await readFile(canonPath)
    return rankCanonMarkdownFallback(query, content, canonPath, {
      project: extractProjectNameFromPath(pp),
      ...(params?.hardInjectProtected !== undefined
        ? { hardInjectProtected: params.hardInjectProtected }
        : {}),
    })
  } catch (err) {
    logger.warn("Novel Search", "rankCanonMarkdownFallback read canon.md failed", { canonPath, error: toErrorMessage(err) })
    return []
  }
}
