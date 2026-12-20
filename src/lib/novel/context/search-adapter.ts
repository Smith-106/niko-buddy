import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { rerankCandidates } from "@/lib/rerank"
import { isTauri } from "@/lib/platform"
import { getWikiStorePort, isNovelHostPortsRegistered } from "../host-port"
import { chunkFingerprint } from "@/lib/chunk-fingerprint"
import type { EmbeddingConfig, LlmConfig, RerankConfig } from "@/types/app-config"
import {
  annotationBoost,
  loadChunkAnnotations,
  type ChunkAnnotationStore,
} from "./chunk-annotation"
import { decomposeNovelQuery, tokenizeForBm25 } from "./bm25-ranking"
import {
  filterCanonDocsByPovMask,
  parseDoesNotKnowFromPovText,
  retrieveCraftRules,
} from "../canon/canon-scope-policy"
import { isEntryCrossGenreMismatch } from "../canon/kb-routing-pure"
import { computeQueryHash, createRetrievalTrace } from "./retrieval-trace"
import { searchReferencePack } from "../memory/reference-pack-reader"
import type { RetrievalSpanSink } from "./retrieval-span"
import { applyShardRecall, type ShardRecallSpec } from "./shard-routing"
import {
  SOURCE_RRF_K_DEFAULT,
  deduplicateResults,
  normalizeResultPath,
  rankSourceResults,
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
  type QueryTierDecision,
} from "./retrieval-confidence-gate"
import { loadSourceTaintLedger, type SourceTaintLedger } from "../memory/source-taint-tracker"
import {
  appendRetrievalTraceQuietly,
  runCanonSearch,
  runGraphSearch,
  runRecentChapterSearch,
  runSearchBranch,
  runVectorSearch,
  searchKeywordWithFtsFallback,
} from "./search-adapter-helpers"
export { runVectorSearch } from "./search-adapter-helpers"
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
  /** R6-A06: Canon Markdown 降级路径启用同章 protected 硬注入。 */
  hardInjectProtected?: boolean
  /** D2.2: 可选本地 Rust 混合重排开关与查询向量透传。 */
  useLocalRustRerank?: boolean
  queryEmbedding?: number[]
}

export interface NovelSearchResult {
  type: "keyword" | "vector" | "graph" | "recent_chapter" | "canon"
  path: string
  title: string
  snippet: string
  relevance: number
  /** 可选存储向量（由 LanceDB 向量召回透传，供本地混合重排免 N+1 重算）。 */
  embedding?: number[]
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

  const effectiveRerankConfig =
    params.rerankConfig ?? (isNovelHostPortsRegistered() ? getWikiStorePort().getState().rerankConfig : undefined)
  const useLocalRustRerank =
    params.useLocalRustRerank ??
    ((effectiveRerankConfig?.enabled === false || effectiveRerankConfig?.recipe === "local") && isTauri()
      ? true
      : undefined)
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
      ...(useLocalRustRerank !== undefined ? { useLocalRustRerank } : {}),
      ...(params.queryEmbedding ? { queryEmbedding: params.queryEmbedding } : {}),
      ...(params.offlineMode !== undefined ? { offlineMode: params.offlineMode } : {}),
      ...(effectiveRerankConfig !== undefined ? { rerankConfig: effectiveRerankConfig } : {}),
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
      const [kw, vec] = await Promise.all([
        params.includeKeyword !== false
          ? runSearchBranch(
              "keyword",
              searchKeywordWithFtsFallback(pp, subQ, topK, branchLimit, authoritativeOnly, params.offlineMode),
            )
          : Promise.resolve<NovelSearchResult[]>([]),
        params.includeVector
          ? runSearchBranch(
              "vector",
              runVectorSearch(pp, subQ, branchLimit, params.embCfg, params.offlineMode),
            )
          : Promise.resolve<NovelSearchResult[]>([]),
      ])
      const subItems: NovelSearchResult[] = []
      if (kw.length > 0) subItems.push(...kw)
      if (vec.length > 0) subItems.push(...(authoritativeOnly ? filterAuthoritative(vec) : vec))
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

async function resolveTaintOptions(
  pp: string,
  params: NovelSearchParams,
  recalledCount: number,
): Promise<DeduplicateRetrievalOptions | undefined> {
  const resolvedTaintLedger =
    params.taintLedger !== undefined
      ? params.taintLedger
      : recalledCount > 0 || params.enableMultiQueryFanout
        ? await loadSourceTaintLedger(pp)
        : null
  const activeTaintLedger =
    resolvedTaintLedger && Object.keys(resolvedTaintLedger.entries).length > 0
      ? resolvedTaintLedger
      : null
  if (!activeTaintLedger && !params.excludeTaintedFromDirectPool) return undefined
  return {
    ...(activeTaintLedger ? { taintLedger: activeTaintLedger } : {}),
    ...(params.excludeTaintedFromDirectPool !== undefined
      ? { excludeTaintedFromDirectPool: params.excludeTaintedFromDirectPool }
      : {}),
  }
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

  let capturedQueryEmbedding = params.queryEmbedding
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
      runSearchBranch(
        "vector",
        runVectorSearch(pp, params.query, branchLimit, params.embCfg, params.offlineMode, (emb) => {
          if (!capturedQueryEmbedding) capturedQueryEmbedding = emb
        }),
      ).then(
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
  const taintOptions = await resolveTaintOptions(pp, params, recalled.length)
  const merged = deduplicateResults(recalled, params.rrfK ?? SOURCE_RRF_K_DEFAULT, taintOptions)
  const filtered = params.authoritativeOnly ? filterAuthoritative(merged) : merged
  recordNovelSearchSpansAndTrace(pp, params, recalled, results.length, merged.length, filtered.length, shardReport)

  const fanned = await runMultiQueryFanoutIfEnabled(pp, params, filtered, topK, tierDecision, taintOptions)
  const annotated = await applyChunkAnnotationBoost(pp, fanned)
  const truncated = await selectSearchCandidatesWithRecipe(pp, params, annotated, topK)
  const reranked = await runConfidenceGatedRerank(
    capturedQueryEmbedding && !params.queryEmbedding
      ? { ...params, queryEmbedding: capturedQueryEmbedding }
      : params,
    truncated,
    topK,
  )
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
  type CanonFact,
} from "../canon/canon-graph-client"
import { visibleInfoFor } from "../memory/process-library"
import { isBlockedByTrustGrades, type TrustGrade } from "../review/trust-grader"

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
  /** R6-A06: 项目体裁标签，用于过滤跨题材 KB-VIEW 参考条目。 */
  projectGenre?: string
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
  projectGenre?: string,
): KbReferenceEntry[] {
  const kbReferences: KbReferenceEntry[] = []
  if (!intent) return kbReferences
  const tokens = tokensForKbMatch(query)
  const routedCollections = routeByQueryIntent(intent).collections
  const cols = (kbRoutingView as { collections?: Record<string, Array<Record<string, unknown>>> }).collections ?? {}
  let budgetExhausted = false
  for (const collection of routedCollections) {
    for (const entry of cols[collection] ?? []) {
      if (projectGenre && isEntryCrossGenreMismatch(entry, projectGenre)) continue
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
        trust: (typeof entry["trust"] === "string" ? entry["trust"].trim() : "") || "blocked",
        query_intent: Array.isArray(entry["query_intent"]) ? (entry["query_intent"] as string[]) : [],
      })
      if (!ok) {
        budgetExhausted = true
        break
      }
    }
    if (budgetExhausted) break
  }
  if (!budgetExhausted && routedCollections.includes("craft")) {
    const seenCraftNames = new Set(
      kbReferences.filter((r) => r.collection === "craft").map((r) => r.name),
    )
    const seenCraftTitles = new Set(
      kbReferences.filter((r) => r.collection === "craft").map((r) => r.title),
    )
    for (const rule of retrieveCraftRules(query, { limit: 4 })) {
      if (seenCraftNames.has(rule.id) || seenCraftNames.has(rule.packId) || seenCraftTitles.has(rule.title)) continue
      seenCraftNames.add(rule.id)
      const ok = pushFirewalledKbRef(kbReferences, budgetState, {
        collection: "craft",
        name: rule.id,
        title: rule.title,
        rawSummary: rule.summary.slice(0, 200),
        path: `reference/craft/${rule.packId}/${rule.id}`,
        trust: rule.trust,
        query_intent: [intent],
      })
      if (!ok) break
    }
  }
  return kbReferences
}

async function loadChannelACanonAndPov(
  params: DualTrackParams,
  capChars: number,
  gaps: KbGap[],
): Promise<{ hardInject: HardInjectItem[]; forbiddenFacts: string[]; truncatedCount: number }> {
  const hardInject: HardInjectItem[] = []
  let hardInjectChars = 0
  let truncatedCount = 0

  // 独立数据源并行：canon 事实与过程库 POV 投影无数据依赖，并发拉取并按原序装配与记 gap
  const [canonLoad, povLoad] = await Promise.all([
    params.povCharacter
      ? getFactsKnownBy(params.projectPath, params.povCharacter, params.chapterNumber)
          .then((facts) => ({ facts, gap: null as KbGap | null }))
          .catch((err) => {
            const msg = toErrorMessage(err)
            logger.warn("Novel Search", "[retrieveDualTrack] getFactsKnownBy failed, degrading channel A", {
              povCharacter: params.povCharacter,
              chapterNumber: params.chapterNumber,
              error: msg,
            })
            return {
              facts: [] as CanonFact[],
              gap: {
                collection: "canon_facts",
                impactedIntents: [params.intent ?? "lookup"],
                message: `canon_facts_unavailable: ${msg}`,
              } as KbGap,
            }
          })
      : Promise.resolve({ facts: [] as CanonFact[], gap: null as KbGap | null }),
    params.povCharacter && params.chapterNumber
      ? visibleInfoFor(params.projectPath, params.povCharacter, params.chapterNumber)
          .then((rawPovText) => ({ rawPovText, gap: null as KbGap | null }))
          .catch((err) => {
            const msg = toErrorMessage(err)
            logger.warn("Novel Search", "[retrieveDualTrack] visibleInfoFor failed, degrading channel A", {
              povCharacter: params.povCharacter,
              chapterNumber: params.chapterNumber,
              error: msg,
            })
            return {
              rawPovText: "",
              gap: {
                collection: "process_library",
                impactedIntents: [params.intent ?? "lookup"],
                message: `process_library_unavailable: ${msg}`,
              } as KbGap,
            }
          })
      : Promise.resolve({ rawPovText: "", gap: null as KbGap | null }),
  ])

  if (canonLoad.gap) gaps.push(canonLoad.gap)
  for (const fact of canonLoad.facts) {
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
    if (povLoad.gap) gaps.push(povLoad.gap)
    const rawPovText = povLoad.rawPovText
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
      }
    }
  }
  return { hardInject, forbiddenFacts, truncatedCount }
}

export async function retrieveDualTrack(params: DualTrackParams): Promise<DualTrackResult> {
  const capChars = params.hardInjectCapChars ?? 3072
  const gaps: KbGap[] = []
  if (params.intent) {
    gaps.push(...routeByQueryIntent(params.intent).gaps)
  }

  const {
    povCharacter: _povCharacter,
    intent: _intent,
    hardInjectCapChars: _hardInjectCapChars,
    trustFilterEnabled: _trustFilterEnabled,
    trustGrades: _trustGrades,
    referencePackPath: _referencePackPath,
    skipChannelBRanked: _skipChannelBRanked,
    projectGenre: _projectGenre,
    ...searchOptions
  } = params

  // 通道 A（canon+POV）、通道 B（全文混合检索）与 KB 参考包互无依赖，并发执行并按原序合并 gaps
  const channelAGaps: KbGap[] = []
  const kbRefGaps: KbGap[] = []
  const [channelA, ranked, kbReferencesRaw] = await Promise.all([
    loadChannelACanonAndPov(params, capChars, channelAGaps),
    _skipChannelBRanked
      ? Promise.resolve<NovelSearchResult[]>([])
      : novelMixedSearch({
          ...searchOptions,
          topK: params.topK ?? 8,
          includeCanon: false,
          ...(params.offlineMode !== undefined ? { offlineMode: params.offlineMode } : {}),
        }),
    // P1-IMP-17 + MOD-15：通道 B 双源（KB-VIEW + Context Firewall）+ 可选离线 SQLite 参考包零 LLM 检索。
    collectKbReferencesForDualTrack(params, kbRefGaps),
  ])
  gaps.push(...channelAGaps, ...kbRefGaps)
  const { hardInject, forbiddenFacts, truncatedCount } = channelA
  let filteredHardInject = hardInject
  let filteredRanked = ranked
  let kbReferences = kbReferencesRaw
  if (params.povCharacter || forbiddenFacts.length > 0) {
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
  const kbReferences = collectKbReferencesWithFirewall(
    params.query,
    params.intent,
    budgetState,
    params.projectGenre,
  )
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
        trust: (typeof hit.trust === "string" ? hit.trust.trim() : "") || "blocked",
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
