import { searchWiki, type SearchWikiOptions } from "@/lib/search"
import { readFile } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { rerankCandidates } from "@/lib/rerank"
import { chunkFingerprint } from "@/lib/chunk-fingerprint"
import type { EmbeddingConfig, LlmConfig, RerankConfig } from "@/types/app-config"
import {
  annotationBoost,
  loadChunkAnnotations,
  type ChunkAnnotationStore,
} from "./chunk-annotation"
import { loadSnapshot, listSnapshots } from "./chapter-ingest"
import { decomposeNovelQuery, rankByBm25, tokenizeForBm25 } from "./bm25-ranking"
import {
  extractProjectNameFromPath,
  filterCanonDocsByPovMask,
  parseDoesNotKnowFromPovText,
  rankCanonMarkdownFallback,
  rerankCanonHitsScoped,
} from "./canon-scope-policy"
import { loadFtsIndex, searchFtsIndex, searchWikiFtsNative } from "./fts-index"
import { computeQueryHash, createRetrievalTrace } from "./retrieval-trace"
import { searchReferencePack } from "./reference-pack-reader"
import type { RetrievalSpanSink } from "./retrieval-span"
import { applyShardRecall, type ShardRecallSpec } from "./shard-routing"
import {
  RETRIEVAL_BUDGET_PATHS,
  getRetrievalBudgetLedger,
} from "./retrieval-budget"
import {
  SOURCE_RRF_K_DEFAULT,
  SEARCH_SOURCE_TIMEOUT_MS,
  deduplicateResults,
  normalizeResultPath,
  rankSourceResults,
  withTimeout,
  type DeduplicateRetrievalOptions,
} from "./retrieval-source-pipeline"
import {
  sanitizeContextWithFirewall,
  sanitizeRetrievalBatchWithFirewall,
} from "./context-firewall"
import {
  DEFAULT_CONFIDENCE_RERANK_TAU,
  routeNovelQueryTier,
  shouldTriggerConfidenceRerank,
  shouldTriggerMultiQueryFanout,
  type DualLevelKeywords,
  type QueryTierDecision,
} from "./retrieval-confidence-gate"
import { loadSourceTaintLedger, type SourceTaintLedger } from "./source-taint-tracker"
// P1-IMP-14: 向量检索孪生（本文件 runVectorSearch / context-engine runVectorSearchForContext）
// 公共核心抽到独立模块 —— 不挂本文件导出面，避免 context-engine.spec / 
// context-pack-freeze.spec 的 vi.mock("./search-adapter") 整体替换后拿到 undefined。
import { resolveCanonQueryEmbedding, runVectorSearchShared } from "./vector-search-core"
// ISS-20260709-039 去孪生：图检索孪生体（matched 单遍 + related 并行）唯一定义点。
import { collectGraphScoredSnippets } from "./graph-search-shared"
// M11-3 切片：检索策略纯函数叶已迁至 ./search-strategy（KB 路由 + 权威谓词 +
// 效用重排 + 多查询融合）。本文件保留编排层（novelMixedSearch / retrieveDualTrack）。
// 对外符号经下述 re-export 原位保留（M 系列纪律：调用方 import 面零改）。
import {
  assertNoTechLeak,
  filterAuthoritative,
  fuseAcrossQueries,
  generateMultiQueries,
  kbRoutingView,
  routeByQueryIntent,
  tokensForKbMatch,
  applySearchRecipe,
  SEARCH_RECIPES,
} from "./search-strategy"
import type { KbGap } from "./search-strategy"
export {
  annotateChunk,
  annotationBoost,
  applyHitlChunkAnnotation,
  chunkAnnotationsPath,
  createEmptyChunkAnnotationStore,
  getAnnotationHistory,
  getChunkAnnotationSummary,
  loadChunkAnnotations,
  mergeAnnotationTagAliases,
  pruneStaleAnnotations,
  saveChunkAnnotations,
} from "./chunk-annotation"
export type {
  AnnotationPolarity,
  ChunkAnnotation,
  ChunkAnnotationHistoryAction,
  ChunkAnnotationHistoryEntry,
  ChunkAnnotationStore,
  ChunkAnnotationSummary,
  HitlAnnotationInput,
} from "./chunk-annotation"
export {
  assertNoTechLeak,
  filterAuthoritative,
  fuseAcrossQueries,
  generateMultiQueries,
  isAuthoritativeGenerationPath,
  isHistoricalProjectionSnippet,
  kbRoutingView,
  loadKbCollectionCounts,
  loadKbRoutingMatrix,
  loadKbRoutingViewBuiltFrom,
  reorderByUsefulness,
  routeByQueryIntent,
  tokensForKbMatch,
  applySearchRecipe,
  SEARCH_RECIPES,
  SEARCH_RECIPE_IDS,
  isSearchRecipeId,
  charShingleJaccard,
  getCharShingles,
  mmrRerank,
  nodeDistanceRerank,
} from "./search-strategy"
export type {
  KbGap,
  KbRoutingMatrix,
  MultiQueryOptions,
  UsefulnessCandidate,
  UsefulnessContext,
  SearchRecipeId,
  SearchRecipeConfig,
  MmrOptions,
  NodeDistanceOptions,
  ApplyRecipeOptions,
} from "./search-strategy"

export interface NovelSearchParams {
  projectPath: string
  query: string
  chapterNumber?: number
  topK?: number
  authoritativeOnly?: boolean
  includeGraph?: boolean
  includeVector?: boolean
  includeKeyword?: boolean
  includeRecentChapters?: boolean
  includeCanon?: boolean
  /** ISS-20260709-023 (DC-7) 渐进式 DI: 缺省回退 useWikiStore。 */
  embCfg?: EmbeddingConfig
  /** C3: RRF fusion constant (default 60), overridable per call — kept a param
   *  (rather than a global) so callers can tune fusion sharpness per query. */
  rrfK?: number
  /** 64 号实施接线: 启用检索留痕（retrieval-trace 消费，flag 默认关——
   *  不传则不产生任何 trace IO）。traceChannel 为通道名（如 hybrid/multi-query）。 */
  traceChannel?: string
  /** 64 号实施接线: trace 关联章节号（缺省 0 = 非章节上下文）。 */
  traceChapter?: number
  /** 波1 检索可解释包 additive: 检索时模型 id（路由证据，EB-1）。 */
  traceModelId?: string
  /** R0-c 运行时 span 面（additive 观测）：不传则完全不产生 span，检索语义/排序零改动。 */
  spans?: RetrievalSpanSink
  /** B3-a 分片召回（可选；不传 = 不启用，路径与现状字节等价）：
   *  分片键（none/type/collection）+ 片内上限（perShardTopK）+ 归并策略（shard-major/score-major）。
   *  片内排序仅在给出 perShardTopK 时发生；RRF 融合、权威过滤次序与 span 契约序均不变。 */
  shards?: ShardRecallSpec
  /** ISS-20260802-004: 检索编排配方 (default/diverse/local/balanced)。缺省为 "default"。 */
  recipe?: import("./search-strategy").SearchRecipeId
  /** ISS-20260802-004: 空间距离重排锚点实体名称/路径列表。 */
  anchors?: readonly string[]
  /** ISS-20260802-004: 原始任务/剧情描述字符串（用于图谱节点提取与锚点对齐）。 */
  task?: string
  /** ISS-20260802-004: 检索图谱（测试注入或按需加载）。 */
  graph?: unknown
  /** W2-2: 显式离线模式开关，透传下游避免读/改全局 store。 */
  offlineMode?: boolean
  /** W2-2: 显式重排配置，透传至 rerankCandidates 避免读全局 store。 */
  rerankConfig?: RerankConfig
  /** W2-2: 显式 LLM 配置，透传至 rerankCandidates 避免读全局 store。 */
  llmConfig?: LlmConfig
  /** MOD-06-ts: 启用 skip tier 零成本短路（空/寒暄查询直接返回空集）。 */
  enableQueryTierSkip?: boolean
  /** MOD-06-ts: 置信重排与 multi-query 扇出触发阈值 τ（默认 0.5）。 */
  confidenceRerankTau?: number
  /** MOD-06-ts: 严格置信闸门（<=1 候选同样短路跳过 rerankCandidates）。 */
  strictConfidenceGate?: boolean
  /** MOD-06-ts: 启用 τ=0.5 门控的 multi-query 扇出与融合。 */
  enableMultiQueryFanout?: boolean
  /** MOD-09: 可选显式污点台账；省略且存在召回候选时按需加载 `.novel/source-taint-ledger.json`。 */
  taintLedger?: SourceTaintLedger | null
  /** MOD-09: 是否将 `needs_review: true` 污点章节完全剔除出检索直通池（默认仅 RRF 0.1x 降权后置）。 */
  excludeTaintedFromDirectPool?: boolean
}

export interface NovelSearchResult {
  type: "keyword" | "vector" | "graph" | "recent_chapter" | "canon"
  path: string
  title: string
  snippet: string
  relevance: number
}

type RankedNovelSearchResult = NovelSearchResult & {
  sourceRank: number
}

// M11-3: isAuthoritativeGenerationPath / isHistoricalProjectionSnippet 已迁至
// ./search-strategy（上已 re-export，符号名/签名不变）。

/** 64 号实施接线（chunk-annotation 消费）：净极性分对 RRF 融合分的微调权重（[-1, 1] → ±15%）。 */
const ANNOTATION_BOOST_WEIGHT = 0.15

/**
 * 64 号实施接线（chunk-annotation 消费）：只读加载标注库并按内容指纹微调候选分。
 * fail-open：空结果、空库、加载异常或无命中标注时均原序返回，保证默认路径字节等价。
 */
async function applyChunkAnnotationBoost(
  projectPath: string,
  items: NovelSearchResult[],
): Promise<NovelSearchResult[]> {
  if (items.length === 0) return items

  let store: ChunkAnnotationStore
  try {
    store = await loadChunkAnnotations(projectPath)
  } catch (err) {
    logger.warn(
      "Novel Search",
      "[novelMixedSearch] Failed to load chunk annotations, continuing without boost",
      { error: toErrorMessage(err) },
    )
    return items
  }

  if (store.annotations.length === 0) return items

  let hasBoost = false
  const scored = items.map((item, idx) => {
    const fingerprintInput = item.snippet.trim() || item.path
    const boost = annotationBoost(chunkFingerprint(fingerprintInput), store)
    if (boost === 0) return { item, idx }
    hasBoost = true
    return {
      item: {
        ...item,
        relevance:
          Math.round(item.relevance * (1 + ANNOTATION_BOOST_WEIGHT * boost) * 1_000_000) /
          1_000_000,
      },
      idx,
    }
  })

  if (!hasBoost) return items

  return scored
    .sort((a, b) => b.item.relevance - a.item.relevance || a.idx - b.idx)
    .map((entry) => entry.item)
}

async function selectSearchCandidatesWithRecipe(
  pp: string,
  params: NovelSearchParams,
  annotated: NovelSearchResult[],
  topK: number,
): Promise<NovelSearchResult[]> {
  const recipe = params.recipe ?? "default"
  if (recipe === "default" || !Object.prototype.hasOwnProperty.call(SEARCH_RECIPES, recipe)) {
    return annotated.slice(0, topK)
  }
  let graph: unknown = params.graph
  let graphBuildFailed = false
  const hasAnchorsOrTask =
    (params.anchors && params.anchors.length > 0) ||
    (typeof params.task === "string" && params.task.trim().length > 0)

  if (!graph && (recipe === "local" || recipe === "balanced") && hasAnchorsOrTask) {
    try {
      const { buildRetrievalGraph } = await import("@/lib/graph-relevance")
      graph = await buildRetrievalGraph(pp)
    } catch (err) {
      logger.warn(
        "Novel Search",
        "[novelMixedSearch] Failed to build retrieval graph for recipe, falling back to default slice",
        { error: toErrorMessage(err) },
      )
      graphBuildFailed = true
    }
  }
  if (graphBuildFailed) return annotated.slice(0, topK)
  try {
    return applySearchRecipe(annotated, {
      recipe,
      topK,
      anchors: params.anchors,
      task: params.task,
      graph,
    })
  } catch (err) {
    logger.warn(
      "Novel Search",
      "[novelMixedSearch] Recipe execution failed, falling back to default slice",
      { error: toErrorMessage(err) },
    )
    return annotated.slice(0, topK)
  }
}

async function runConfidenceGatedRerank(
  params: NovelSearchParams,
  truncated: NovelSearchResult[],
  topK: number,
): Promise<NovelSearchResult[]> {
  const gate = shouldTriggerConfidenceRerank(
    truncated,
    params.confidenceRerankTau ?? DEFAULT_CONFIDENCE_RERANK_TAU,
  )
  const shouldInvoke = truncated.length <= 1 ? params.strictConfidenceGate !== true : gate.shouldRerank

  params.spans?.span("rerank_trigger", {
    candidates: truncated.length,
    decision: truncated.length > 1 && gate.shouldRerank ? "rerank" : "skip",
  })

  if (!shouldInvoke) {
    return truncated.slice(0, topK)
  }

  return rerankCandidates(
    params.query,
    truncated.map((item) => ({
      ...item,
      id: `${item.type}:${normalizeResultPath(item.path)}`,
      source: item.type,
    })),
    {
      topK,
      purpose: "用于小说剧情搜索，优先返回最能支撑当前剧情推进、设定一致性和记忆调用的结果。",
      ...(params.offlineMode !== undefined ? { offlineMode: params.offlineMode } : {}),
      ...(params.rerankConfig !== undefined ? { rerankConfig: params.rerankConfig } : {}),
      ...(params.llmConfig !== undefined ? { llmConfig: params.llmConfig } : {}),
    },
  )
}

async function runMultiQueryFanoutIfEnabled(
  pp: string,
  params: NovelSearchParams,
  initialResults: NovelSearchResult[],
  topK: number,
  tierDecision?: QueryTierDecision,
  taintOptions?: DeduplicateRetrievalOptions,
): Promise<NovelSearchResult[]> {
  if (!params.enableMultiQueryFanout) return initialResults
  const tau = params.confidenceRerankTau ?? DEFAULT_CONFIDENCE_RERANK_TAU
  const fanout = shouldTriggerMultiQueryFanout({
    query: params.query,
    initialCandidates: initialResults,
    tau,
    tierDecision,
  })
  if (!fanout.shouldFanout) return initialResults

  const subQueries = generateMultiQueries(params.query, decomposeNovelQuery(params.query), {
    maxQueries: fanout.maxQueries,
  })
  const extraQueries = subQueries.slice(1)
  if (extraQueries.length === 0) return initialResults

  const authoritativeOnly = params.authoritativeOnly === true
  const branchLimit = authoritativeOnly ? Math.max(topK * 3, 15) : topK
  const extraBatches = await Promise.all(
    extraQueries.map(async (subQ) => {
      const subItems: NovelSearchResult[] = []
      if (params.includeKeyword !== false) {
        const kw = await runSearchBranch(
          "keyword",
          searchKeywordWithFtsFallback(pp, subQ, topK, branchLimit, authoritativeOnly, params.offlineMode),
        )
        subItems.push(...kw)
      }
      if (params.includeVector) {
        const vec = await runSearchBranch(
          "vector",
          runVectorSearch(pp, subQ, branchLimit, params.embCfg, params.offlineMode),
        )
        subItems.push(...(authoritativeOnly ? filterAuthoritative(vec) : vec))
      }
      return subItems
    }),
  )
  const fused = fuseAcrossQueries([initialResults, ...extraBatches], params.rrfK ?? SOURCE_RRF_K_DEFAULT, taintOptions)
  return authoritativeOnly ? filterAuthoritative(fused) : fused
}

function recordNovelSearchSpansAndTrace(
  pp: string,
  params: NovelSearchParams,
  recalled: RankedNovelSearchResult[],
  rawCount: number,
  mergedCount: number,
  filteredCount: number,
  shardReport: ReturnType<typeof applyShardRecall> | null,
): void {
  if (params.spans) {
    const byType: Record<string, number> = {}
    for (const item of recalled) byType[item.type] = (byType[item.type] ?? 0) + 1
    params.spans.span("sources", {
      total: recalled.length,
      ...byType,
      ...(shardReport
        ? {
            shardKey: shardReport.key,
            shardCount: shardReport.shardCount,
            shardPolicy: shardReport.policy,
            shardPerTopK: shardReport.perShardTopK ?? 0,
            shardKept: shardReport.outputCount,
            shardInput: shardReport.inputCount,
          }
        : {}),
    })
  }
  params.spans?.span("rrf", {
    raw: rawCount,
    merged: mergedCount,
    rrfK: params.rrfK ?? SOURCE_RRF_K_DEFAULT,
  })
  params.spans?.span("tiering", {
    filtered: filteredCount,
    tier1: Math.min(3, filteredCount),
    tier2: Math.max(0, Math.min(20, filteredCount) - 3),
    tier3: Math.max(0, filteredCount - 20),
  })
  void pp
}

export async function novelMixedSearch(params: NovelSearchParams): Promise<NovelSearchResult[]> {
  const pp = normalizePath(params.projectPath)
  const topK = params.topK ?? 5
  const authoritativeOnly = params.authoritativeOnly === true
  const branchLimit = authoritativeOnly ? Math.max(topK * 3, 15) : topK
  const results: RankedNovelSearchResult[] = []

  // MOD-06-ts：零成本查询路由（dualLevel 随 tierDecision 复用至图谱检索，tokenize span 保持精简契约）
  const tierDecision = routeNovelQueryTier(params.query)
  params.spans?.span("tokenize", { tokens: tokenizeForBm25(params.query).length })

  if (params.enableQueryTierSkip && tierDecision.tier === "skip") {
    recordNovelSearchSpansAndTrace(pp, params, [], 0, 0, 0, null)
    params.spans?.span("rerank_trigger", { candidates: 0, decision: "skip" })
    params.spans?.span("cap_degrade", { before: 0, after: 0, dropped: 0 })
    return []
  }

  const promises: Promise<void>[] = []

  if (params.includeKeyword !== false) {
    promises.push(
      runSearchBranch(
        "keyword",
        searchKeywordWithFtsFallback(pp, params.query, topK, branchLimit, authoritativeOnly, params.offlineMode),
      ).then((scoped) => {
        results.push(...rankSourceResults(scoped))
      }),
    )
  }

  if (params.includeVector) {
    promises.push(
      runSearchBranch("vector", runVectorSearch(pp, params.query, branchLimit, params.embCfg, params.offlineMode)).then(
        (items) => {
          const scopedVector = authoritativeOnly ? filterAuthoritative(items).slice(0, topK) : items
          if (scopedVector.length === 0 && params.includeKeyword === false) {
            return runSearchBranch(
              "keyword",
              searchKeywordWithFtsFallback(pp, params.query, topK, branchLimit, authoritativeOnly, params.offlineMode),
            ).then((scopedKw) => {
              results.push(...rankSourceResults(scopedKw))
            })
          }
          results.push(...rankSourceResults(scopedVector))
        },
      ),
    )
  }

  if (params.includeGraph) {
    promises.push(
      runSearchBranch("graph", runGraphSearch(pp, params.query, branchLimit, tierDecision.dualLevel)).then((items) => {
        results.push(...rankSourceResults(authoritativeOnly ? filterAuthoritative(items).slice(0, topK) : items))
      }),
    )
  }

  if (params.includeRecentChapters) {
    promises.push(
      runSearchBranch("recent_chapter", runRecentChapterSearch(pp, topK)).then((items) => {
        results.push(...rankSourceResults(items))
      }),
    )
  }

  if (params.includeCanon) {
    promises.push(
      runSearchBranch("canon", runCanonSearch(pp, params.query, params)).then((items) => {
        results.push(...rankSourceResults(items))
      }),
    )
  }

  await Promise.all(promises)

  const shardReport = params.shards ? applyShardRecall(results, params.shards) : null
  const recalled: RankedNovelSearchResult[] = shardReport ? shardReport.items : results
  const resolvedTaintLedger =
    params.taintLedger !== undefined
      ? params.taintLedger
      : recalled.length > 0 || params.enableMultiQueryFanout
        ? await loadSourceTaintLedger(pp)
        : null
  const activeTaintLedger =
    resolvedTaintLedger && Object.keys(resolvedTaintLedger.entries).length > 0
      ? resolvedTaintLedger
      : null
  const taintOptions: DeduplicateRetrievalOptions | undefined =
    activeTaintLedger || params.excludeTaintedFromDirectPool
      ? {
          ...(activeTaintLedger ? { taintLedger: activeTaintLedger } : {}),
          ...(params.excludeTaintedFromDirectPool !== undefined
            ? { excludeTaintedFromDirectPool: params.excludeTaintedFromDirectPool }
            : {}),
        }
      : undefined
  const merged = deduplicateResults(recalled, params.rrfK ?? SOURCE_RRF_K_DEFAULT, taintOptions)
  const filtered = params.authoritativeOnly ? filterAuthoritative(merged) : merged
  recordNovelSearchSpansAndTrace(pp, params, recalled, results.length, merged.length, filtered.length, shardReport)

  const fanned = await runMultiQueryFanoutIfEnabled(pp, params, filtered, topK, tierDecision, taintOptions)
  const annotated = await applyChunkAnnotationBoost(pp, fanned)
  const truncated = await selectSearchCandidatesWithRecipe(pp, params, annotated, topK)
  const reranked = await runConfidenceGatedRerank(params, truncated, topK)
  const firewalled = sanitizeRetrievalBatchWithFirewall(reranked).items

  params.spans?.span("cap_degrade", {
    before: fanned.length,
    after: firewalled.length,
    dropped: Math.max(0, fanned.length - firewalled.length),
  })

  if (params.traceChannel) {
    const trace = createRetrievalTrace({
      traceId: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      chapter: params.traceChapter ?? 0,
      query: params.query,
      channel: params.traceChannel,
      latencyMs: 0,
      queryHash: computeQueryHash(params.query),
      modelId: params.traceModelId,
      corpusFilter: { authoritativeOnly: params.authoritativeOnly === true },
      hits: firewalled.slice(0, topK).map((r) => ({
        sourceId: normalizeResultPath(r.path),
        sourceType: "material" as const,
        score: typeof r.relevance === "number" ? r.relevance : 0,
      })),
    })
    void appendRetrievalTraceQuietly(pp, trace)
  }

  assertNoTechLeak(firewalled)
  return firewalled
}

/**
 * 64 号实施接线: 追加检索 trace 到 .niko-buddy/retrieval-traces.jsonl（每行一条）。
 * 静默失败（观测层不得影响主检索路径）。
 */
async function appendRetrievalTraceQuietly(
  projectPath: string,
  trace: import("./retrieval-trace").RetrievalTraceEntry,
): Promise<void> {
  try {
    const { readFile, writeFileAtomic } = await import("@/commands/fs")
    const filePath = `${projectPath}/.niko-buddy/retrieval-traces.jsonl`
    let existing = ""
    try {
      existing = await readFile(filePath)
    } catch {
      existing = ""
    }
    const line = JSON.stringify(trace)
    await writeFileAtomic(filePath, existing ? `${existing.trimEnd()}\n${line}\n` : `${line}\n`)
  } catch {
    // 观测层失败静默
  }
}

async function runSearchBranch<T>(label: string, promise: Promise<T>): Promise<T> {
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

/**
 * P1-IMP-14: 薄包装（签名零变化）—— 通道 B 向量分支，无相关性门控 + 逐条守卫。
 * 调用点 novelMixedSearch 一字未动；导出仅供 vector-search-parity.spec 与
 * context-engine 孪生对拍（生产调用方无需改用）。
 */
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

async function searchKeywordWithFtsFallback(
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
  } catch {
    // 原生 SQLite FTS5 查询失败或未就绪时优雅回退 JSON FTS + BM25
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
            } catch {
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
  } catch {
    // 持久 FTS 读取或检索失败时优雅回退 searchWiki + BM25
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

async function runGraphSearch(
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
  } catch {
    return []
  }
}

async function runRecentChapterSearch(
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
  } catch {
    return []
  }
}

async function runCanonSearch(
  pp: string,
  query: string,
  params?: Pick<NovelSearchParams, "chapterNumber" | "embCfg" | "offlineMode">,
): Promise<NovelSearchResult[]> {
  if (typeof searchCanonHybrid === "function") {
    const queryEmbedding = await resolveCanonQueryEmbedding(query, {
      offlineMode: params?.offlineMode,
      embeddingConfig: params?.embCfg,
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
    })
  } catch {
    return []
  }
}

// M11-3: filterAuthoritative 已迁至 ./search-strategy（上已回引，行为不变）。

export interface SearchPlotOptions {
  scene?: string
  topK?: number
  includeKeyword?: boolean
  includeVector?: boolean
  includeGraph?: boolean
  includeRecentChapters?: boolean
  includeCanon?: boolean
}

export async function searchPlot(
  projectPath: string,
  query: string,
  options?: SearchPlotOptions,
): Promise<NovelSearchResult[]> {
  return novelMixedSearch({
    projectPath,
    query,
    topK: options?.topK ?? 10,
    includeKeyword: options?.includeKeyword ?? true,
    includeVector: options?.includeVector ?? true,
    includeGraph: options?.includeGraph ?? true,
    includeRecentChapters: options?.includeRecentChapters ?? true,
    includeCanon: options?.includeCanon ?? false,
  })
}

// ============================================================================
// E-02 (run-execute-1, 双库架构蓝图 EPIC-02): 检索双轨不对称 — 硬注入物理隔离
// ============================================================================

// M11-3: kbRoutingView 定义（含 P1-IMP-08 消费面注释）已迁至 ./search-strategy，
// 上已 re-export；`import { z }` 随 KB schema 同迁。以下三行留守（retrieveDualTrack 在用）。
import {
  getFactsKnownBy,
  searchCanonHybrid,
  type CanonFact,
  type CanonSearchHit,
} from "./canon-graph-client"
import { visibleInfoFor } from "./process-library"
import { isBlockedByTrustGrades, type TrustGrade } from "./trust-grader"

// M11-3: KB 路由消费（KB schema / loadKb* / KbGap / routeByQueryIntent /
// assertNoTechLeak）已迁至 ./search-strategy（上已回引 + re-export，行为不变）。

/**
 * E-02 (C-1): 硬注入条目 — 与 NovelSearchResult 类型隔离 (无 relevance 排名字段,
 * 不产 NovelSearchResult, 物理隔离由类型系统背书)。
 */
export interface HardInjectItem {
  /** canon | process_library */
  source: "canon" | "process_library"
  /** 实体标识 (ref, 供追溯/去重)。 */
  ref: string
  /** 注入文本 (POV 过滤后, 恒真信息)。 */
  text: string
  /** 来源事实 id (canon) 或投影段名 (process_library)。 */
  origin: string
}

/**
 * E-02 (C-1): 双轨检索编排 — 通道 A 硬注入 (RRF 前物理隔离) + 通道 B 语义检索。
 * novelMixedSearch 既有 RRF 代码路径一字不动 (includeCanon:false 走通道 B)。
 * 输出 { hardInject, ranked, gaps, usage } — hy3 RetrievalRouter 形状。
 */
export interface DualTrackParams extends Omit<NovelSearchParams, "includeCanon"> {
  /** 主 POV 角色 (缺省 undefined → 不注入过程库投影, canon 仍按无 POV 过滤)。 */
  povCharacter?: string
  /** 意图 (draft/plan/revise/style/lookup) — 前置路由门。 */
  intent?: string
  /** 硬注入预算 cap (chars, 缺省 computeContextBudget 口径)。 */
  hardInjectCapChars?: number
  /** E-06 (C-2): trust 过滤开关 (默认 false → 字节级回退现状)。 */
  trustFilterEnabled?: boolean
  /** E-06 (C-2): path → trust 档位映射 (消费方提供; blocked 条目被剔除)。 */
  trustGrades?: Record<string, TrustGrade>
  /** Phase 1A / G1：可选离线 SQLite 参考包路径（如 `weknora-wiki-v1.sqlite`），纳入通道 B。 */
  referencePackPath?: string
  /** W5-1：跳过通道 B 全文检索，仅返回通道 A hardInject（供 loadHardInjectForContextBuild 避免重复检索）。 */
  skipChannelBRanked?: boolean
}

export interface DualTrackResult {
  hardInject: HardInjectItem[]
  ranked: NovelSearchResult[]
  gaps: KbGap[]
  /** P1-IMP-17: KB-VIEW 条目关键词/域匹配零 LLM 检索结果（通道 B 双源）。 */
  kbReferences?: KbReferenceEntry[]
  usage: { hardInjectChars: number; capChars: number; ratio: number; truncatedCount: number }
}

/** P1-IMP-17: KB-VIEW 外部链条目（通道 B 双源之关键词/域匹配零 LLM 源）。 */
export interface KbReferenceEntry {
  collection: string
  name: string
  title: string
  summary?: string
  path: string
  trust: string
  query_intent: string[]
}

// M11-3: tokensForKbMatch 已迁至 ./search-strategy（上已回引，行为不变）。

/**
 * E-02 (C-1/C-4): 双轨装配 — 通道 A 硬注入 (canon 恒真事实 + 过程库 POV 投影,
 * 预算 cap 条目级裁剪, 超限记 truncatedCount 不静默); 通道 B novelMixedSearch
 * (includeCanon:false, 既有 RRF 主体零改动)。硬注入项从不 push 进 RRF results。
 */
function pushFirewalledKbRef(
  kbReferences: KbReferenceEntry[],
  state: { chars: number; budget: number },
  candidate: Omit<KbReferenceEntry, "summary"> & { rawSummary?: string },
): boolean {
  if (candidate.trust === "blocked") return true
  let summary = candidate.rawSummary
  if (summary) {
    const fw = sanitizeContextWithFirewall(summary, {
      path: candidate.path,
      sourceType: "kb_reference",
      trustGrade: candidate.trust,
    })
    if (fw.blockedByTrust) return true
    if (fw.strippedCount > 0) summary = fw.sanitizedText || undefined
  }
  const entryText = `${candidate.title} ${summary ?? ""}`
  if (state.chars + entryText.length > state.budget) return false
  const { rawSummary: _ignored, ...rest } = candidate
  kbReferences.push({ ...rest, summary })
  state.chars += entryText.length
  return true
}

function collectKbReferencesWithFirewall(
  query: string,
  intent: string | undefined,
  budgetState: { chars: number; budget: number } = { chars: 0, budget: 2048 },
): KbReferenceEntry[] {
  const kbReferences: KbReferenceEntry[] = []
  if (!intent) return kbReferences
  const tokens = tokensForKbMatch(query)
  const cols = (kbRoutingView as { collections?: Record<string, Array<Record<string, unknown>>> }).collections ?? {}
  for (const collection of routeByQueryIntent(intent).collections) {
    /* v8 ignore next -- 台账 search-adapter.ts L767：routeByQueryIntent 的 collections 按 K-11 安全不变量恒不含 tech（见 search-strategy.ts L147 注释），此处是出口兜底断言 */
    if (collection === "tech") continue
    for (const entry of cols[collection] ?? []) {
      const name = String(entry["name"] ?? "")
      const title = String(entry["title"] ?? "")
      const domain = Array.isArray(entry["domain"]) ? (entry["domain"] as string[]).join(" ") : ""
      if (!tokens.some((t) => `${name} ${title} ${domain}`.toLowerCase().includes(t))) continue
      const ok = pushFirewalledKbRef(kbReferences, budgetState, {
        collection,
        name,
        title,
        rawSummary: entry["purpose"] ? String(entry["purpose"]).slice(0, 200) : undefined,
        path: `reference/${collection}/${name}`,
        trust: String(entry["trust"] ?? "reference_only"),
        query_intent: Array.isArray(entry["query_intent"]) ? (entry["query_intent"] as string[]) : [],
      })
      if (!ok) break
    }
  }
  return kbReferences
}

export async function retrieveDualTrack(params: DualTrackParams): Promise<DualTrackResult> {
  const capChars = params.hardInjectCapChars ?? 3072
  const hardInject: HardInjectItem[] = []
  let hardInjectChars = 0
  let truncatedCount = 0

  const gaps: KbGap[] = []
  if (params.intent) {
    gaps.push(...routeByQueryIntent(params.intent).gaps)
  }

  const canonFacts: CanonFact[] = params.povCharacter
    ? await getFactsKnownBy(params.projectPath, params.povCharacter, params.chapterNumber).catch(() => [])
    : []
  for (const fact of canonFacts) {
    const text = `${fact.sourceId} ${fact.predicate} ${fact.targetId}`
    if (hardInjectChars + text.length > capChars) {
      truncatedCount += 1
      continue
    }
    hardInject.push({
      source: "canon",
      ref: `canon:${fact.id ?? fact.sourceId}:${fact.predicate}`,
      text,
      origin: fact.id ?? "canon-fact",
    })
    hardInjectChars += text.length
  }
  let forbiddenFacts: string[] = []
  if (params.povCharacter && params.chapterNumber) {
    const rawPovText = await visibleInfoFor(params.projectPath, params.povCharacter, params.chapterNumber).catch(() => "")
    const fwPov = rawPovText
      ? sanitizeContextWithFirewall(rawPovText, { sourceType: "process_library" })
      : null
    const povText = fwPov ? (fwPov.strippedCount > 0 ? fwPov.sanitizedText : rawPovText) : ""
    if (povText) {
      forbiddenFacts = parseDoesNotKnowFromPovText(povText)
      if (hardInjectChars + povText.length > capChars) {
        truncatedCount += 1
      } else {
        hardInject.push({
          source: "process_library",
          ref: `process_library:${params.povCharacter}:${params.chapterNumber}`,
          text: povText,
          origin: "visibleInfoFor",
        })
        hardInjectChars += povText.length
      }
    }
  }

  const {
    povCharacter: _povCharacter,
    intent: _intent,
    hardInjectCapChars: _hardInjectCapChars,
    trustFilterEnabled: _trustFilterEnabled,
    trustGrades: _trustGrades,
    referencePackPath: _referencePackPath,
    skipChannelBRanked: _skipChannelBRanked,
    ...searchOptions
  } = params
  const ranked = _skipChannelBRanked
    ? []
    : await novelMixedSearch({
        ...searchOptions,
        topK: params.topK ?? 8,
        includeCanon: false,
        ...(params.offlineMode !== undefined ? { offlineMode: params.offlineMode } : {}),
      })

  // P1-IMP-17 + MOD-15：通道 B 双源（KB-VIEW + Context Firewall）+ 可选离线 SQLite 参考包零 LLM 检索。
  const kbReferencesRaw = await collectKbReferencesForDualTrack(params, gaps)
  let filteredHardInject = hardInject
  let filteredRanked = ranked
  let kbReferences = kbReferencesRaw
  if (forbiddenFacts.length > 0) {
    const povHardKeep = filteredHardInject.filter((item) => item.source === "process_library")
    const povHardCheck = filterCanonDocsByPovMask(
      filteredHardInject.filter((item) => item.source !== "process_library"),
      { povCharacter: params.povCharacter, forbiddenFacts },
    )
    const povRankedCheck = filterCanonDocsByPovMask(filteredRanked, {
      povCharacter: params.povCharacter,
      forbiddenFacts,
    })
    filteredHardInject = [...povHardCheck.allowed, ...povHardKeep]
    filteredRanked = povRankedCheck.allowed
    const povBlockedTotal = povHardCheck.blockedCount + povRankedCheck.blockedCount
    if (povBlockedTotal > 0) {
      gaps.push({
        collection: "canon_pov_mask",
        impactedIntents: [params.intent ?? "lookup"],
        message: `pov_mask_blocked: ${povBlockedTotal} 条未知秘密越权条目已过滤`,
      })
    }
  }
  if (params.trustFilterEnabled && params.trustGrades) {
    const grades = params.trustGrades
    const preTrustHardLen = filteredHardInject.length
    const preTrustRankedLen = filteredRanked.length
    filteredHardInject = filteredHardInject.filter((item) => !isBlockedByTrustGrades(grades, item.origin) && !isBlockedByTrustGrades(grades, item.ref))
    filteredRanked = filteredRanked.filter((r) => !isBlockedByTrustGrades(grades, r.path))
    kbReferences = kbReferencesRaw.filter((ref) => ref.trust !== "blocked" && !isBlockedByTrustGrades(grades, ref.path))
    const blockedCount = (preTrustHardLen - filteredHardInject.length) + (preTrustRankedLen - filteredRanked.length) + (kbReferencesRaw.length - kbReferences.length)
    if (blockedCount > 0) {
      gaps.push({ collection: "trust", impactedIntents: [params.intent ?? "lookup"], message: `trust_blocked: ${blockedCount} 条 blocked 条目被过滤（GOV-TRUST-05）` })
    }
  } else if (params.trustFilterEnabled && !params.trustGrades) {
    gaps.push({ collection: "trust", impactedIntents: [params.intent ?? "lookup"], message: "trust_grades_missing: trustFilterEnabled=true 但 trustGrades 缺失，过滤空转（GOV-TRUST-05）" })
  }

  assertNoTechLeak(filteredHardInject.map((item) => ({ collection: item.source })))
  assertNoTechLeak(filteredRanked)
  assertNoTechLeak(kbReferences)

  const finalHardInjectChars = filteredHardInject.reduce((sum, item) => sum + item.text.length, 0)
  return {
    hardInject: filteredHardInject,
    ranked: filteredRanked,
    gaps,
    kbReferences,
    usage: {
      hardInjectChars: finalHardInjectChars,
      capChars,
      ratio: capChars > 0 ? finalHardInjectChars / capChars : 0,
      truncatedCount,
    },
  }
}

async function collectKbReferencesForDualTrack(params: DualTrackParams, gaps: KbGap[]): Promise<KbReferenceEntry[]> {
  const budgetState = { chars: 0, budget: 2048 }
  const kbReferences = collectKbReferencesWithFirewall(params.query, params.intent, budgetState)
  if (!params.intent || !params.referencePackPath || budgetState.chars >= budgetState.budget) return kbReferences
  const allowedCols = routeByQueryIntent(params.intent).collections.filter((c) => c !== "tech" && c !== "blocked")
  if (allowedCols.length === 0) return kbReferences
  try {
    const packOut = await searchReferencePack({ packPath: params.referencePackPath, query: params.query, collections: allowedCols, limit: 6 })
    assertNoTechLeak(packOut.hits)
    for (const hit of packOut.hits) {
      const ok = pushFirewalledKbRef(kbReferences, budgetState, {
        collection: hit.collection,
        name: hit.slug || hit.id,
        title: hit.title,
        rawSummary: (hit.snippet || hit.summary || "").slice(0, 200) || undefined,
        path: hit.path,
        trust: hit.trust || "reference_only",
        query_intent: [params.intent],
      })
      if (!ok) break
    }
  } catch (err) {
    const msg = toErrorMessage(err)
    if (msg.includes("FS_SCOPE_DENIED") || msg.includes("REFERENCE_PACK_BLOCKED_COLLECTION") || msg.includes("tech 隔离断言失败")) throw err
    logger.warn("Novel Search", "[retrieveDualTrack] referencePack unavailable, degrading locally", { packPath: params.referencePackPath, error: msg })
    gaps.push({ collection: "reference_pack", impactedIntents: [params.intent], message: `reference_pack_unavailable: ${msg}` })
  }
  return kbReferences
}

// M11-3: 效用重排（E-02 C-7）+ multi-query 机械层（64 号）已迁至
// ./search-strategy（re-export 保面，行为不变）。
