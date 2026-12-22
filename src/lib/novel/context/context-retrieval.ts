// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT
//
// context-retrieval.ts — F8 (Round-8 评估)：检索簇从 context-engine.ts 抽出的第三个子模块。
//
// 抽出范围（与 engine 字节级成冸）：computeIrrelevantRatio /
// searchRelevantContent / searchRelevantContentUnified / runVectorSearchForContext /
// searchGraphRelevantContent。本模块是检索簇的唯一定义点；
// context-engine 经 re-export 保持既有 import 面不变（spec 与
// context-data-sources 不动——后者仍经由 context-engine re-export 消费）。
//
// 端夏校准：原来的模块级 contextGaps / contextGapsActive 不下沉；
// 改为参数注入（gapSink + gapsActive）。这是 engine 建立的模式
// 同款（recordGap 注入卷，参见 buildLoadContext）：非 build 期间默认
// 关闭（__setGapRecorderForTests 默认 active=false），这是乎所有直接
// 调用的单测环境下的原始行为。
//

import { searchWiki, tokenizeQuery } from "@/lib/search"
import type { NovelConfig } from "@/types/app-config"
import { getWikiStorePort } from "../host-port"
import { readFile } from "@/commands/fs"
import { logger } from "@/lib/utils"
import {
  isAuthoritativeGenerationPath,
  isHistoricalProjectionSnippet,
  novelMixedSearch,
  retrieveDualTrack,
  reorderByUsefulness,
  kbRoutingView,
  type DualTrackResult,
  type KbReferenceEntry,
  type NovelSearchResult,
} from "./search-adapter"
import { resolveCanonCandidateEmbeddingsBatch, resolveCanonQueryEmbedding as resolveCanonQueryEmbeddingShared, runVectorSearchShared } from "./vector-search-core"
// ISS-20260709-039 去孪生：图检索孪生体（matched 单遍 + related 并行）唯一定义点。
import { collectGraphScoredSnippets } from "../canon/graph-search-shared"
import { RETRIEVAL_BUDGET_PATHS, getRetrievalBudgetLedger } from "./retrieval-budget"
import { rerankCandidates } from "@/lib/rerank"
import { isTauri } from "@/lib/platform"
import { selectRelevantNovelVectorResults } from "../kernel/vector-relevance"
import { reorderByEntityBoost } from "../canon/entity-boost"
import {
  enrichCandidatesForLocalRerank,
  loadHardInjectForContextBuildImpl,
} from "./context-retrieval-hard-inject"
import { logDegradation } from "./context-engine-gaps"
import { searchWikiViaFtsOrFallback, type BuildReadCache } from "./context-engine-temporal"
import { searchCanonHybrid, type CanonSearchHit } from "../canon/canon-graph-client"
import { extractProjectNameFromPath, filterCanonDocsByPovMask, parseDoesNotKnowFromPovText, rerankCanonHitsScoped } from "../canon/canon-scope-policy"
import type { ContextBuildSession, ContextGapReason } from "./context-data-source"
import type { BuildContextOptions, ContextEntity, ContextGap, ContextPack } from "./context-engine"
import { buildTrustGradeMap, isBlockedByTrustGrades, type TrustGrade } from "../review/trust-grader"
import { resolveChapterPovCharacter } from "../character/character-cognition"
import { visibleInfoFor } from "../memory/process-library"

import {
  sanitizeContextWithFirewall,
  sanitizeRetrievalBatchWithFirewall,
} from "./context-firewall"
import { applyInjectionAuditToText, isLocalNovelChapterPath } from "../skills/prompt-injection-auditor"
import { auditRagSource, isRagTrustAllowed } from "./rag-trust-audit"
import {
  DEFAULT_CONFIDENCE_RERANK_TAU,
  buildGraphTruncationState,
  formatGraphTruncationNotice,
  routeNovelQueryTier,
  shouldTriggerConfidenceRerank,
  splitDualLevelKeywords,
} from "./retrieval-confidence-gate"
import type { AuditableRetrievalResult } from "./retrieval-source-pipeline"
import {
  isChapterSourceTainted,
  loadSourceTaintLedger,
  type SourceTaintLedger,
} from "../memory/source-taint-tracker"

/** R2-W06：检索函数可选参数，在 BuildContextOptions 基础上透传 per-build gap 记录器与会话。 */
export interface ContextRetrievalOptions extends BuildContextOptions {
  /** E-06: 可选覆盖 trustGrades 映射（缺省时由 kbRoutingView 构建）。 */
  trustGrades?: Record<string, TrustGrade>
  recordGap?: (ref: string, reason?: ContextGapReason) => void
  buildSession?: ContextBuildSession
  /** MOD-06-ts: 启用 skip tier 零成本短路（空/寒暄查询直接返回空串）。 */
  enableQueryTierSkip?: boolean
  /** MOD-06-ts: 置信重排触发阈值 τ（默认 0.5）。 */
  confidenceRerankTau?: number
  /** MOD-06-ts: 严格置信闸门（<=1 候选也短路跳过 rerankCandidates）。 */
  strictConfidenceGate?: boolean
  /** MOD-09: 默认从上下文直通注入池剔除 `needs_review: true` 污点章节（默认 true）。 */
  excludeTaintedFromDirectPool?: boolean
  /** MOD-09: 可选显式污点台账，避免重复读盘。 */
  taintLedger?: SourceTaintLedger | null
  /** E-02/W15: 双轨检索意图（缺省 "draft"），用于 KB 参考源路由。 */
  intent?: string
  /** R6-A06: 可选项目体裁标签，透传 retrieveDualTrack 过滤跨题材参照。 */
  projectGenre?: string
  /** R7-A04: 可选 POV 禁用未知事实列表（省略时按章节 POV 从过程库解析）。 */
  forbiddenFacts?: readonly string[]
  /** PERF-B4: 请求级共享读缓存，用于关键词索引分支优先走 FTS 索引避免全盘 wiki 扫描。 */
  readCache?: BuildReadCache
}

/**
 * Build-scoped gap recorder。默认关闭（active=false）——与 engine 内
 * 原来的 contextGapsActive=false 默认一致，直接调用的单测
 * 环境下不记录任何 gap。build 期间由 context-engine wrapper
 * 设 record。
 */
let gapSink: ContextGap[] | null = null
let gapsActive = false

/** 仅供单测 / engine wrapper 注入：设置 build 作用域的 gap 记录器。 */
export function __setGapRecorderForTests(sink: ContextGap[] | null, active: boolean): void {
  gapSink = sink
  gapsActive = active
}

/**
 * EPIC-003 / ADR-32 / TASK-008: contextPack 无关内容占比启发式统计（ROI 采集）。
 *
 * 启发式：从 contextPack 的 characterStates + relatedSettings + cognitionStates
 * 字段提取候选 entity name（行首 / "X知道" / "X不知道" 模式 + 标点分隔的短词），
 * 统计其中未被 activeEntities name 覆盖的比例 = irrelevantRatio。
 *
 * 这是 stub-grade 启发式（非精确 NER），用于 A/B 趋势对比（enabled vs disabled
 * 平均占比下降即验证条件路由降低无关内容）。零候选时返回 0（无法判定）。
 *
 * G-002/G-003 跨章节统计：多次 contextPack 装配累积样本，A/B variant 对比。
 * 导出用于 conditional-routing-roi.spec.ts 直接测试。
 */
export function computeIrrelevantRatio(
  pack: ContextPack,
  activeEntities: ContextEntity[],
): number {
  // 从 contextPack 字段提取候选 entity name（character/setting 类）。
  const candidateNames = new Set<string>()
  const fields = [pack.characterStates, pack.relatedSettings, pack.cognitionStates]
  for (const field of fields) {
    if (!field || typeof field !== "string") continue
    for (const line of field.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      // 模式1："X知道：..." / "X不知道：..." / "X知晓：..."（cognitionStates 典型）
      // 注意：doesNotKnow 模式 "X不知道：" 必须先匹配（否则 knows 正则的 `(.+?)`
      // 会贪婪捕获 "X不" 作 name 污染候选集）。`[^不\n]+?` 排除 "不" 前缀。
      const doesNotKnowMatch = trimmed.match(/^([^不\n]+?)不知道[了了]?[：:]/)
      if (doesNotKnowMatch && doesNotKnowMatch[1]) {
        const name = doesNotKnowMatch[1].trim()
        if (name.length >= 1 && name.length <= 20) candidateNames.add(name)
        continue
      }
      const cognitionMatch = trimmed.match(/^([^不\n]+?)知道[了了]?[：:]/)
      if (cognitionMatch && cognitionMatch[1]) {
        const name = cognitionMatch[1].trim()
        if (name.length >= 1 && name.length <= 20) candidateNames.add(name)
        continue
      }
      // 模式2：行首短名词（characterStates / relatedSettings 列表项 "- Alice：..."）
      const listItemMatch = trimmed.match(/^[-*]?\s*([^\s：:、，,]{1,20})[：:]/)
      if (listItemMatch && listItemMatch[1]) {
        candidateNames.add(listItemMatch[1].trim())
      }
    }
  }
  if (candidateNames.size === 0) return 0 // 无候选 → 0（无法判定无关占比）

  // activeEntities name 集合（路由筛选出的相关 entity）。
  const activeNames = new Set(
    activeEntities.map((e) => e.name).filter((n) => n.length > 0),
  )
  if (activeNames.size === 0) {
    // 零 active entity（路由降级全量或 disabled）→ 全部候选视为无关。
    return 1
  }

  // 统计未被 activeEntities 覆盖的候选占比 = irrelevantRatio。
  let irrelevantCount = 0
  for (const name of candidateNames) {
    if (!activeNames.has(name)) irrelevantCount += 1
  }
  return irrelevantCount / candidateNames.size
}

/**
 * ISS-20260709-038 去孪生：非 Unified `searchRelevantContent` 已删（死代码）。
 *
 * 删除证据（grep，生产零调用）：
 * - 生产调用方唯一 `context-data-sources.ts:526` 走 `searchRelevantContentUnified`；
 * - `searchRelevantContent\b` 在 src 下的生产引用仅剩本别名 + engine 包容转发 +
 *   barrel 再导出（spec 调用除外，见下）。
 * 向后兼容：保留同名同签名的已废弃别名，直转 Unified（签名一致
 * `(pp, task, chapterNumber, limit, options) => Promise<string>`，生产行为零变化——
 * 原先生产路径本就只走 Unified）。engine 侧 wrapper 与 barrel 导出面不变。
 *
 * @deprecated 直接使用 `searchRelevantContentUnified`。
 */
export const searchRelevantContent = searchRelevantContentUnified

function recordRetrievalGap(
  options: Pick<ContextRetrievalOptions, "recordGap" | "buildSession"> | undefined,
  ref: string,
  reason: ContextGapReason = "datasource_error",
): void {
  if (options?.recordGap) {
    options.recordGap(ref, reason)
  } else if (options?.buildSession) {
    options.buildSession.recordGap(ref, reason)
  }
}

interface UnifiedCandidateItem {
  id: string
  path: string
  title: string
  snippet: string
  source: string
  relevance?: number
  needs_review?: boolean
  taintReasons?: readonly string[]
  dirtySources?: readonly string[]
  license?: string
  adrScore?: number
  /** DEF-014: 候选条目携带了畸形 trust 元数据（如 NaN/Infinity adrScore 或非字符串 license），需 fail-closed 拦截。 */
  invalidTrustMeta?: boolean
  /** 稠密语义向量（供 Rust `canon_rerank_local` 触发 `local_hybrid_semantic` 混合语义重排）。 */
  embedding?: number[]
}

/** DEF-015: POV 解析异常时的 fail-closed 哨兵——仅放行无 knownBy 限制或通配符 "*" 的公开事实，严禁泄露任何角色专属秘密。 */
const POV_FAIL_CLOSED_SENTINEL = "__pov_unresolved_public_only__"

interface UnifiedPovResolution {
  povCharacter: string | undefined
  failed: boolean
}

function pickCandidateTrustMeta(item: unknown): { license?: string; adrScore?: number; invalidTrustMeta?: boolean } {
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

function extractCandidateEmbedding(item: unknown): number[] | undefined {
  if (!item || typeof item !== "object") return undefined
  const vec = (item as { embedding?: unknown }).embedding
  if (!Array.isArray(vec) || vec.length === 0) return undefined
  return vec.every((v) => typeof v === "number" && Number.isFinite(v)) ? (vec as number[]) : undefined
}

function buildUnifiedCandidates(
  semanticResults: readonly NovelSearchResult[],
  indexResults: ReadonlyArray<{ path: string; title: string; snippet?: string; needs_review?: boolean; embedding?: number[] }>,
  vectorResults: ReadonlyArray<{ path: string; title: string; snippet?: string; needs_review?: boolean; embedding?: number[] }>,
  taintLedger: SourceTaintLedger | null,
  excludeTainted: boolean,
): UnifiedCandidateItem[] {
  const raw: UnifiedCandidateItem[] = [
    ...semanticResults.map((result) => {
      const aud = result as AuditableRetrievalResult
      const embedding = extractCandidateEmbedding(result)
      return {
        id: `${result.type}:${result.path}`,
        path: result.path,
        title: result.title,
        snippet: result.snippet ?? "",
        source: result.type,
        relevance: result.relevance,
        ...pickCandidateTrustMeta(result),
        ...(embedding ? { embedding } : {}),
        ...(aud.needs_review ? { needs_review: true } : {}),
        ...(aud.taintReasons?.length ? { taintReasons: aud.taintReasons } : {}),
        ...(aud.dirtySources?.length ? { dirtySources: aud.dirtySources } : {}),
      }
    }),
    ...indexResults.map((result) => {
      const embedding = extractCandidateEmbedding(result)
      return {
        id: `index:${result.path}`,
        path: result.path,
        title: result.title,
        snippet: result.snippet ?? "",
        source: "index",
        ...pickCandidateTrustMeta(result),
        ...(embedding ? { embedding } : {}),
        ...(result.needs_review ? { needs_review: true } : {}),
      }
    }),
    ...vectorResults.map((result, index) => {
      const embedding = extractCandidateEmbedding(result)
      return {
        id: `vector-context:${index}:${result.title}`,
        path: result.path,
        title: result.title,
        snippet: result.snippet ?? "",
        source: "vector_context",
        ...pickCandidateTrustMeta(result),
        ...(embedding ? { embedding } : {}),
        ...(result.needs_review ? { needs_review: true } : {}),
      }
    }),
  ]

  const seenPaths = new Set<string>()
  const out: UnifiedCandidateItem[] = []
  for (const item of raw) {
    const path = typeof item.path === "string" ? item.path : ""
    /* v8 ignore next -- defensive fallback when retrieval item snippet is undefined */
    const snippet = item.snippet ?? ""
    if (!snippet || !path || isHistoricalProjectionSnippet(path, snippet)) continue
    if (!isAuthoritativeGenerationPath(path)) continue
    if (seenPaths.has(path)) continue
    seenPaths.add(path)

    const ledgerHit = isChapterSourceTainted(taintLedger, path)
    const isTainted = Boolean(item.needs_review || ledgerHit)
    if (excludeTainted && isTainted) continue
    out.push(
      isTainted
        ? {
            ...item,
            needs_review: true,
            ...(!item.taintReasons?.length && ledgerHit?.taintReasons.length
              ? { taintReasons: ledgerHit.taintReasons }
              : {}),
            ...(!item.dirtySources?.length && ledgerHit?.dirtySources.length
              ? { dirtySources: ledgerHit.dirtySources }
              : {}),
          }
        : item,
    )
  }
  return out
}

function orderUnifiedCandidatesWithTaintBarrier(
  reranked: readonly UnifiedCandidateItem[],
  novelConfig: ContextRetrievalOptions["novelConfig"],
  entityHints: readonly string[],
  chapterNumber: number | undefined,
  boostEntities: readonly string[],
  excludeTainted: boolean,
  taintLedger?: SourceTaintLedger | null,
  sourceCandidates?: readonly UnifiedCandidateItem[],
): UnifiedCandidateItem[] {
  const sourceMap = new Map<string, UnifiedCandidateItem>()
  for (const c of sourceCandidates ?? []) {
    if (c.path) sourceMap.set(c.path, c)
  }

  const rehydrated = reranked.map((r) => {
    const ledgerHit = r.path ? isChapterSourceTainted(taintLedger, r.path) : null
    const prev = r.path ? sourceMap.get(r.path) : undefined
    const isTainted = Boolean(r.needs_review || ledgerHit || prev?.needs_review)
    const taintReasons = r.taintReasons?.length
      ? r.taintReasons
      : ledgerHit?.taintReasons.length
        ? ledgerHit.taintReasons
        : prev?.taintReasons
    const dirtySources = r.dirtySources?.length
      ? r.dirtySources
      : ledgerHit?.dirtySources.length
        ? ledgerHit.dirtySources
        : prev?.dirtySources
    const license = r.license ?? prev?.license
    const adrScore = r.adrScore ?? prev?.adrScore
    const invalidTrustMeta = Boolean(r.invalidTrustMeta || prev?.invalidTrustMeta)
    return {
      ...r,
      ...(license !== undefined ? { license } : {}),
      ...(adrScore !== undefined ? { adrScore } : {}),
      ...(invalidTrustMeta ? { invalidTrustMeta: true } : {}),
      ...(isTainted ? { needs_review: true } : {}),
      ...(taintReasons?.length ? { taintReasons } : {}),
      ...(dirtySources?.length ? { dirtySources } : {}),
    }
  })

  const usefulnessOrdered = novelConfig?.usefulnessRerankEnabled
    ? reorderByUsefulness(rehydrated, { entityHints, chapterNumber })
    : rehydrated

  const mapped = usefulnessOrdered.map((r) => ({
    id: r.id,
    path: r.path,
    title: r.title,
    snippet: r.snippet ?? "",
    source: r.source,
    ...(r.relevance !== undefined ? { relevance: r.relevance } : {}),
    ...(r.license !== undefined ? { license: r.license } : {}),
    ...(r.adrScore !== undefined ? { adrScore: r.adrScore } : {}),
    ...(r.invalidTrustMeta ? { invalidTrustMeta: true } : {}),
    ...(r.needs_review ? { needs_review: true } : {}),
    ...(r.taintReasons?.length ? { taintReasons: r.taintReasons } : {}),
    ...(r.dirtySources?.length ? { dirtySources: r.dirtySources } : {}),
  }))

  const boosted = novelConfig?.entityBoostEnabled
    ? reorderByEntityBoost(mapped, [...boostEntities], novelConfig.entityBoostWeight ?? 0.4)
    : mapped

  if (excludeTainted) {
    return boosted.filter((item) => !item.needs_review)
  }
  const clean = boosted.filter((item) => !item.needs_review)
  const tainted = boosted.filter((item) => Boolean(item.needs_review))
  return [...clean, ...tainted]
}

async function runUnifiedRerankWithConfidenceGate(
  query: string,
  dedupedCandidates: UnifiedCandidateItem[],
  limit: number,
  options: ContextRetrievalOptions,
): Promise<UnifiedCandidateItem[]> {
  const gate = shouldTriggerConfidenceRerank(
    dedupedCandidates,
    options.confidenceRerankTau ?? DEFAULT_CONFIDENCE_RERANK_TAU,
  )
  const shouldInvoke =
    dedupedCandidates.length <= 1 ? options.strictConfidenceGate !== true : gate.shouldRerank
  if (!shouldInvoke) {
    return dedupedCandidates.slice(0, Math.max(limit * 2, limit))
  }

  const rerankStartedAt = Date.now()
  const budgetLedger = getRetrievalBudgetLedger()
  budgetLedger.ensureRollback(
    RETRIEVAL_BUDGET_PATHS.contextRerank,
    (ctx: UnifiedCandidateItem[]) => ctx,
  )
  const storeState = getWikiStorePort().getState()
  const effectiveRerankConfig = options.rerankConfig ?? storeState.rerankConfig
  const effectiveEmbeddingConfig = options.embeddingConfig ?? storeState.embeddingConfig
  const effectiveNovelConfig = options.novelConfig ?? storeState.novelConfig
  const wantsLocalRust =
    (effectiveRerankConfig?.enabled === false || effectiveRerankConfig?.recipe === "local") &&
    effectiveNovelConfig?.usefulnessRerankEnabled !== false &&
    isTauri()
  const queryEmbedding = wantsLocalRust && effectiveEmbeddingConfig
    ? await resolveCanonQueryEmbedding(query, {
        offlineMode: options.offlineMode,
        embeddingConfig: effectiveEmbeddingConfig,
      })
    : undefined
  const enrichedCandidates = wantsLocalRust
    ? await enrichCandidatesForLocalRerank(
        dedupedCandidates,
        queryEmbedding,
        effectiveEmbeddingConfig,
        limit,
        (text) => resolveCanonQueryEmbedding(text, { offlineMode: options.offlineMode, embeddingConfig: effectiveEmbeddingConfig }),
        (texts) => resolveCanonCandidateEmbeddingsBatch(texts, { offlineMode: options.offlineMode, embeddingConfig: effectiveEmbeddingConfig }),
      )
    : dedupedCandidates
  return rerankCandidates(query, enrichedCandidates, {
    topK: Math.max(limit * 2, limit),
    purpose: "用于构建小说写作上下文，优先保留最能支撑当前章节任务的记忆、设定、伏笔和正史约束。",
    ...(wantsLocalRust ? { useLocalRustRerank: true } : {}),
    ...(queryEmbedding ? { queryEmbedding } : {}),
    ...(options.offlineMode !== undefined ? { offlineMode: options.offlineMode } : {}),
    ...(options.llmConfig !== undefined ? { llmConfig: options.llmConfig } : {}),
    ...(effectiveRerankConfig !== undefined ? { rerankConfig: effectiveRerankConfig } : {}),
  }).catch((err: unknown) => {
    logger.warn("ContextRetrieval", "rerankCandidates failed, rolling back to deduped candidates", { error: String(err) })
    budgetLedger.check(RETRIEVAL_BUDGET_PATHS.contextRerank, Date.now() - rerankStartedAt)
    return budgetLedger.rollback<UnifiedCandidateItem[], UnifiedCandidateItem[]>(
      RETRIEVAL_BUDGET_PATHS.contextRerank,
      dedupedCandidates,
    )
  })
}

function formatUnifiedContextLines(
  ordered: ReadonlyArray<{ title: string; snippet?: string; path?: string; license?: string; adrScore?: number; invalidTrustMeta?: boolean }>,
  canonHits: readonly CanonSearchHit[],
  limit: number,
  truncationNotice: string,
  options?: Pick<ContextRetrievalOptions, "recordGap" | "buildSession">,
  kbReferences: readonly KbReferenceEntry[] = [],
): string {
  const trustedOrdered = ordered.filter((item) => {
    // DEF-014: 携带畸形 trust 元数据（如 NaN/Infinity adrScore 或非法 license）时 fail-closed 拦截，绝不按无元数据放行。
    if (item.invalidTrustMeta || (item.adrScore !== undefined && !Number.isFinite(item.adrScore))) {
      recordRetrievalGap(options, `searchResults:trust:${item.path ?? item.title}`, "datasource_error")
      return false
    }
    if (item.license === undefined && typeof item.adrScore !== "number") return true
    const verdict = auditRagSource({
      ...(item.license !== undefined ? { license: item.license } : {}),
      ...(typeof item.adrScore === "number" ? { adrScore: item.adrScore } : {}),
    })
    if (isRagTrustAllowed(verdict)) return true
    recordRetrievalGap(options, `searchResults:trust:${item.path ?? item.title}`, "datasource_error")
    return false
  })
  const safeOrdered = sanitizeRetrievalBatchWithFirewall(
    trustedOrdered.map((r) => ({ ...r, snippet: r.snippet ?? "" })),
  ).items
  const merged: string[] = []
  const seen = new Set<string>()
  for (const result of safeOrdered) {
    const rawSnippet = result.snippet
    const audited = applyInjectionAuditToText(rawSnippet, { isLocalChapter: isLocalNovelChapterPath(result.path) })
    if (audited.verdict.action === "drop") {
      recordRetrievalGap(options, `searchResults:injection:${result.path ?? result.title}`, "datasource_error")
      continue
    }
    if (audited.verdict.action === "sanitize" && audited.changed) {
      recordRetrievalGap(options, `searchResults:injection:${result.path ?? result.title}`, "datasource_error")
      if (!audited.text && rawSnippet.trim().length > 0) continue
    }
    const finalSnippet = audited.text
    const key = `${result.title}|${finalSnippet.slice(0, 50)}`
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(`- ${result.title}: ${finalSnippet}`)
  }

  const canonLines: string[] = []
  for (const hit of canonHits) {
    if (!hit?.title && !hit?.snippet) continue
    const rawSnippet = hit.snippet ?? ""
    const fw = sanitizeContextWithFirewall(rawSnippet, { sourceType: "canon" })
    if (fw.blockedByTrust) continue
    const snippet = fw.strippedCount > 0 ? fw.sanitizedText : rawSnippet
    if (fw.strippedCount > 0 && !snippet && rawSnippet.trim().length > 0) continue
    const label = hit.referenceChapter
      ? `[Canon·第${hit.referenceChapter}章] ${hit.title}`
      : `[Canon] ${hit.title}`
    const key = `${label}|${snippet.slice(0, 50)}`
    if (seen.has(key)) continue
    seen.add(key)
    canonLines.push(`- ${label}: ${snippet}`)
  }

  const kbLines: string[] = []
  for (const ref of kbReferences) {
    if (!ref || ref.trust === "blocked") continue
    const summaryRaw = ref.summary ?? ""
    const rawText = `${ref.title}${summaryRaw ? `: ${summaryRaw}` : ""}`
    const fw = sanitizeContextWithFirewall(rawText, {
      path: ref.path,
      sourceType: "kb_reference",
      trustGrade: ref.trust,
    })
    if (fw.blockedByTrust) continue
    const textBody = fw.strippedCount > 0 ? fw.sanitizedText : rawText
    if (fw.strippedCount > 0 && !textBody && rawText.trim().length > 0) continue
    const line = `[KB:${ref.collection}] ${textBody}`
    const key = `kb:${ref.path}|${line.slice(0, 50)}`
    if (seen.has(key)) continue
    seen.add(key)
    kbLines.push(`- ${line}`)
  }

  const maxTotal = Math.max(limit * 2, limit)
  let body: string
  if (canonLines.length === 0 && kbLines.length === 0) {
    body = merged.slice(0, maxTotal).join("\n")
  } else {
    const canonQuota = canonLines.length > 0 ? Math.min(canonLines.length, Math.max(1, Math.min(3, Math.floor(maxTotal / 3)))) : 0
    const kbQuota = kbLines.length > 0 ? Math.min(kbLines.length, Math.max(1, Math.min(2, Math.floor(maxTotal / 4)))) : 0
    const reserveCap = Math.max(canonQuota + kbQuota === 0 ? 0 : 1, Math.floor(maxTotal / 2))
    const totalReserved = Math.min(canonQuota + kbQuota, Math.max(canonQuota, kbQuota, reserveCap))
    const canonGuaranteed = Math.min(canonQuota, totalReserved)
    const kbGuaranteed = Math.min(kbQuota, Math.max(0, totalReserved - canonGuaranteed))
    const primaryBudget = Math.max(0, maxTotal - (canonGuaranteed + kbGuaranteed))
    const primaryLines = merged.slice(0, primaryBudget)
    const guaranteedCanon = canonLines.slice(0, canonGuaranteed)
    const guaranteedKb = kbLines.slice(0, kbGuaranteed)
    const overflowPool = [...canonLines.slice(canonGuaranteed), ...kbLines.slice(kbGuaranteed)]
    const remainingBudget = Math.max(0, maxTotal - primaryLines.length - guaranteedCanon.length - guaranteedKb.length)
    const combined = [...primaryLines, ...guaranteedCanon, ...guaranteedKb, ...overflowPool.slice(0, remainingBudget)]
    body = combined.slice(0, maxTotal).join("\n")
  }
  return truncationNotice ? [body, truncationNotice].filter(Boolean).join("\n") : body
}

/**
 * R4: 为 Canon 混合检索按需解析 query embedding（非阻断；离线/未启用/缺失模型或异常时返回 undefined）。
 */
async function resolveCanonQueryEmbedding(
  query: string,
  options: Pick<ContextRetrievalOptions, "offlineMode" | "embeddingConfig">,
): Promise<number[] | undefined> {
  return resolveCanonQueryEmbeddingShared(query, {
    offlineMode: options.offlineMode,
    embeddingConfig: options.embeddingConfig,
    onError: (err) => logDegradation("canon query embedding failed, degrading to lexical search", err),
  })
}

function resolveTrustGrades(
  novelConfig: NovelConfig,
  override?: Record<string, TrustGrade>,
): Record<string, TrustGrade> | undefined {
  return (
    override ??
    (novelConfig.trustFilterEnabled !== false
      ? buildTrustGradeMap(kbRoutingView as Parameters<typeof buildTrustGradeMap>[0])
      : undefined)
  )
}

/** 解析统一检索的章节 POV 角色（显式入参优先；IO/解析异常时 fail-closed 标记 failed 并下发公开只读哨兵）。 */
async function resolveUnifiedChapterPov(
  pp: string,
  chapterNumber: number | undefined,
  options: ContextRetrievalOptions,
): Promise<UnifiedPovResolution> {
  if (options.povCharacter !== undefined) {
    return { povCharacter: options.povCharacter, failed: false }
  }
  if (!chapterNumber || chapterNumber <= 0) {
    return { povCharacter: undefined, failed: false }
  }
  try {
    const resolved = await resolveChapterPovCharacter(pp, chapterNumber)
    return { povCharacter: resolved ?? undefined, failed: false }
  } catch (err: unknown) {
    logger.warn("ContextRetrieval", "resolveChapterPovCharacter failed during unified retrieval", {
      chapterNumber,
      error: String(err),
    })
    recordRetrievalGap(options, "canonHits:pov_character", "datasource_error")
    return { povCharacter: POV_FAIL_CLOSED_SENTINEL, failed: true }
  }
}

async function loadUnifiedSemanticCandidates(params: {
  pp: string
  task: string
  query: string
  chapterNumber: number | undefined
  limit: number
  novelConfig: NovelConfig
  options: ContextRetrievalOptions
  excludeTainted: boolean
  trustGrades: Record<string, TrustGrade> | undefined
  anchors: string[]
  povPromise: Promise<UnifiedPovResolution>
}): Promise<{
  semanticResults: NovelSearchResult[]
  truncationNotice: string
  kbReferences: KbReferenceEntry[]
}> {
  const { pp, task, query, chapterNumber, limit, novelConfig, options, excludeTainted, trustGrades, anchors, povPromise } = params
  const rerankConfig = options.rerankConfig ?? getWikiStorePort().getState().rerankConfig
  const recipe = rerankConfig?.recipe
  const trustEnabled = novelConfig.trustFilterEnabled !== false
  if (novelConfig.dualKbRoutingEnabled) {
    let truncationNotice = ""
    const povResolution = await povPromise
    const povCharacter = povResolution.failed ? undefined : povResolution.povCharacter
    const projectGenre = options.projectGenre ?? (novelConfig.genre?.trim() || undefined)
    const dual = await Promise.resolve()
      .then(() =>
        retrieveDualTrack({
          projectPath: pp,
          query,
          task,
          chapterNumber,
          ...(povCharacter ? { povCharacter } : {}),
          ...(projectGenre ? { projectGenre } : {}),
          intent: options.intent ?? "draft",
          topK: Math.max(limit * 2, 6),
          authoritativeOnly: true,
          includeKeyword: true,
          includeVector: true,
          includeGraph: true,
          includeRecentChapters: true,
          excludeTaintedFromDirectPool: excludeTainted,
          ...(options.taintLedger !== undefined ? { taintLedger: options.taintLedger } : {}),
          embCfg: options.embeddingConfig,
          ...(options.offlineMode !== undefined ? { offlineMode: options.offlineMode } : {}),
          ...(options.rerankConfig !== undefined ? { rerankConfig: options.rerankConfig } : {}),
          ...(options.llmConfig !== undefined ? { llmConfig: options.llmConfig } : {}),
          ...(options.referencePackPath !== undefined ? { referencePackPath: options.referencePackPath } : {}),
          trustFilterEnabled: trustEnabled,
          ...(trustGrades ? { trustGrades } : {}),
          recipe,
          anchors,
        }),
      )
      .catch((err: unknown) => {
      logger.warn("ContextRetrieval", "dual-track semantic retrieval failed, degrading to empty", { error: String(err) })
      logDegradation("dual-track semantic retrieval failed, degrading to empty", err, { retrievalFailed: true })
      recordRetrievalGap(options, "searchResults:semantic", "datasource_error")
      return null
    })
    for (const gap of dual?.gaps ?? []) {
      const isBudget = gap.message.includes("budget_exceeded") || gap.collection === "hardInject"
      recordRetrievalGap(
        options,
        `dualTrack:${gap.collection}${gap.message ? `:${gap.message}` : ""}`,
        isBudget ? "budget_exceeded" : "datasource_error",
      )
    }
    if (dual?.usage && dual.usage.truncatedCount > 0) {
      options.buildSession?.recordTruncated(
        "hardInject",
        "protected",
        dual.usage.hardInjectChars + dual.usage.truncatedCount,
        dual.usage.hardInjectChars,
      )
      truncationNotice = formatGraphTruncationNotice({
        truncated: true,
        stage: "hybrid",
        originalCount: dual.hardInject.length + dual.usage.truncatedCount,
        retainedCount: dual.hardInject.length,
        reason: "hard_inject_budget_cap",
      })
    }
    return {
      semanticResults: dual ? dual.ranked : [],
      truncationNotice,
      kbReferences: dual?.kbReferences ?? [],
    }
  }
  const semanticResults = await novelMixedSearch({
    projectPath: pp,
    query,
    task,
    chapterNumber,
    topK: Math.max(limit * 2, 6),
    authoritativeOnly: true,
    includeKeyword: true,
    includeVector: true,
    includeGraph: true,
    includeRecentChapters: true,
    includeCanon: false,
    excludeTaintedFromDirectPool: excludeTainted,
    ...(options.taintLedger !== undefined ? { taintLedger: options.taintLedger } : {}),
    embCfg: options.embeddingConfig,
    ...(options.offlineMode !== undefined ? { offlineMode: options.offlineMode } : {}),
    ...(options.rerankConfig !== undefined ? { rerankConfig: options.rerankConfig } : {}),
    ...(options.llmConfig !== undefined ? { llmConfig: options.llmConfig } : {}),
    recipe,
    anchors,
  }).catch((err: unknown) => {
    logger.warn("ContextRetrieval", "mixed semantic retrieval failed, degrading to empty", { error: String(err) })
    logDegradation("mixed semantic retrieval failed, degrading to empty", err, { retrievalFailed: true })
    recordRetrievalGap(options, "searchResults:semantic", "datasource_error")
    return []
  })
  return { semanticResults, truncationNotice: "", kbReferences: [] }
}

async function filterCanonHitsWithPovMask(params: {
  pp: string
  chapterNumber: number | undefined
  canonHits: readonly CanonSearchHit[]
  options: ContextRetrievalOptions
  povResolution: UnifiedPovResolution
}): Promise<CanonSearchHit[]> {
  const { pp, chapterNumber, canonHits, options, povResolution } = params
  if (canonHits.length === 0) return [...canonHits]

  const povCharacter = options.povCharacter ?? povResolution.povCharacter

  let forbiddenFacts: readonly string[] = options.forbiddenFacts ?? []
  if (
    options.forbiddenFacts === undefined &&
    povCharacter &&
    !povResolution.failed &&
    chapterNumber &&
    chapterNumber > 0
  ) {
    const rawPovText = await visibleInfoFor(pp, povCharacter, chapterNumber).catch((err: unknown) => {
      logger.warn("ContextRetrieval", "visibleInfoFor failed during canon POV mask filter", {
        povCharacter,
        chapterNumber,
        error: String(err),
      })
      recordRetrievalGap(options, "canonHits:pov_visibility", "datasource_error")
      return ""
    })
    const fwPov = rawPovText
      ? sanitizeContextWithFirewall(rawPovText, { sourceType: "process_library" })
      : null
    const povText = fwPov ? (fwPov.strippedCount > 0 ? fwPov.sanitizedText : rawPovText) : ""
    forbiddenFacts = povText ? parseDoesNotKnowFromPovText(povText) : []
  }

  if (!povCharacter && forbiddenFacts.length === 0) {
    return [...canonHits]
  }

  const masked = filterCanonDocsByPovMask(canonHits, {
    ...(povCharacter ? { povCharacter } : {}),
    ...(forbiddenFacts.length > 0 ? { forbiddenFacts } : {}),
  })
  if (masked.blockedCount > 0) {
    recordRetrievalGap(options, "canonHits:pov_mask", "tier_compressible")
  }
  return masked.allowed
}

function searchUnifiedKeywordIndex(pp: string, task: string, limit: number, options: ContextRetrievalOptions) {
  const indexQuery = `关键词索引 向量索引 ${task}`
  const topK = Math.max(limit, 4)
  return searchWikiViaFtsOrFallback(pp, indexQuery, topK, options.readCache, () =>
    searchWiki(pp, indexQuery, {
      rerank: true,
      topK,
      rerankPurpose: "用于补充剧情上下文中的索引和记忆条目。",
      includeVector: false,
      ...(options.offlineMode !== undefined ? { offlineMode: options.offlineMode } : {}),
      ...(options.llmConfig !== undefined ? { llmConfig: options.llmConfig } : {}),
      ...(options.rerankConfig !== undefined ? { rerankConfig: options.rerankConfig } : {}),
    }),
  ).catch((err: unknown) => {
    logger.warn("ContextRetrieval", "keyword index retrieval failed, degrading to empty", { error: String(err) })
    logDegradation("keyword index retrieval failed, degrading to empty", err, { retrievalFailed: true })
    recordRetrievalGap(options, "searchResults:keyword", "datasource_error")
    return []
  })
}

export async function searchRelevantContentUnified(
  pp: string,
  task: string,
  chapterNumber: number | undefined,
  limit: number,
  options: ContextRetrievalOptions = {},
): Promise<string> {
  const tierDecision = routeNovelQueryTier(task)
  if (options.enableQueryTierSkip && tierDecision.tier === "skip") return ""
  const dualKeywords = splitDualLevelKeywords(task)
  const tokens = tokenizeQuery(task)
  const entityHints = tokens.filter((t) => t.length >= 2).slice(0, 5)
  const queryParts = [task]
  if (chapterNumber) queryParts.push(`chapter ${chapterNumber}`)
  if (entityHints.length > 0) {
    queryParts.push(entityHints.join(" "), "伏笔", "人物", "设定", "时间线")
  } else {
    queryParts.push("伏笔", "人物", "设定")
  }
  const query = queryParts.join(" ")

  const novelConfig = options.novelConfig ?? getWikiStorePort().getState().novelConfig
  const trustGrades = resolveTrustGrades(novelConfig, options.trustGrades)
  const anchors = [
    ...(options.entityNames ?? []),
    ...entityHints,
    ...dualKeywords.ll_keywords.filter((k) => !entityHints.includes(k)),
  ]
  const canonQuery = task.trim() || entityHints.join(" ")
  const excludeTainted = options.excludeTaintedFromDirectPool !== false

  // 单次共享 POV 解析 Promise，供双轨检索、Rust canon_search 服务端 known_by 过滤与本地 POV 遮蔽复用。
  const povPromise = resolveUnifiedChapterPov(pp, chapterNumber, options)

  const [{ semanticResults, truncationNotice: downstreamTruncationNotice, kbReferences }, indexResults, canonHits] = await Promise.all([
    loadUnifiedSemanticCandidates({
      pp,
      task,
      query,
      chapterNumber,
      limit,
      novelConfig,
      options,
      excludeTainted,
      trustGrades,
      anchors,
      povPromise,
    }),
    searchUnifiedKeywordIndex(pp, task, limit, options),
    (async (): Promise<CanonSearchHit[]> => {
      if (typeof searchCanonHybrid !== "function") return []
      const [queryEmbedding, povResolution] = await Promise.all([
        resolveCanonQueryEmbedding(canonQuery, options),
        povPromise,
      ])
      const povCharacter = povResolution.povCharacter
      const shouldReportCanonMeta = Boolean(options.recordGap || options.buildSession)
      return searchCanonHybrid(pp, canonQuery, {
        chapterMax: chapterNumber,
        limit: Math.max(Math.min(limit, 6), 3),
        ...(queryEmbedding ? { queryEmbedding } : {}),
        ...(povCharacter ? { povCharacter } : {}),
        ...(shouldReportCanonMeta
          ? {
              onMeta: (meta: { degraded: boolean; graphTruncated: boolean; truncationReason?: string | null }) => {
                if (meta.degraded) {
                  recordRetrievalGap(options, "searchResults:canon:degraded", "datasource_error")
                } else if (meta.graphTruncated) {
                  recordRetrievalGap(options, "searchResults:canon:truncated", "budget_exceeded")
                }
              },
            }
          : {}),
      }).catch((err: unknown): CanonSearchHit[] => {
        logger.warn("ContextRetrieval", "canon hybrid search failed, degrading to empty", { error: String(err) })
        logDegradation("canon hybrid search failed, degrading to empty", err)
        recordRetrievalGap(options, "searchResults:canon", "datasource_error")
        return []
      })
    })(),
  ])
  const vectorResults = semanticResults.some((r) => r.type === "vector")
    ? []
    : await runVectorSearchForContext(pp, query, limit, options).catch((err: unknown) => {
        logger.warn("ContextRetrieval", "vector retrieval failed, degrading to empty", { error: String(err) })
        logDegradation("vector retrieval failed, degrading to empty", err, { retrievalFailed: true })
        recordRetrievalGap(options, "searchResults:vector", "datasource_error")
        return []
      })

  const hasAnyCandidates = semanticResults.length > 0 || indexResults.length > 0 || vectorResults.length > 0
  const taintLedger =
    options.taintLedger !== undefined
      ? options.taintLedger
      : hasAnyCandidates
        ? await loadSourceTaintLedger(pp)
        : null
  const dedupedCandidates = buildUnifiedCandidates(
    semanticResults,
    indexResults,
    vectorResults,
    taintLedger,
    excludeTainted,
  )
  const activeCandidates =
    novelConfig.trustFilterEnabled !== false && trustGrades
      ? dedupedCandidates.filter((c) => {
          if (!isBlockedByTrustGrades(trustGrades, c.path)) return true
          recordRetrievalGap(options, `searchResults:trust:${c.path}`, "datasource_error")
          return false
        })
      : dedupedCandidates

  const povResolution = await povPromise
  const [reranked, filteredCanonHits] = await Promise.all([
    runUnifiedRerankWithConfidenceGate(query, activeCandidates, limit, { ...options, novelConfig }),
    filterCanonHitsWithPovMask({
      pp,
      chapterNumber,
      canonHits,
      options,
      povResolution,
    }),
  ])
  const boostEntities = [...(options.entityNames ?? []), ...entityHints]
  const ordered = orderUnifiedCandidatesWithTaintBarrier(
    reranked,
    novelConfig,
    entityHints,
    chapterNumber,
    boostEntities,
    excludeTainted,
    taintLedger,
    activeCandidates,
  )
  const scopedCanonHits = rerankCanonHitsScoped(canonQuery, filteredCanonHits, {
    project: extractProjectNameFromPath(pp),
  })
  return formatUnifiedContextLines(ordered, scopedCanonHits, limit, downstreamTruncationNotice, options, kbReferences)
}

/** 向量检索薄包装（签名兼容，公共流程在 vector-search-core.runVectorSearchShared）。 */
export async function runVectorSearchForContext(
  pp: string,
  query: string,
  limit: number,
  options: ContextRetrievalOptions = {},
): Promise<{ title: string; snippet: string; path: string; embedding?: number[] }[]> {
  const hits = await runVectorSearchShared({
    pp,
    query,
    limit,
    embCfg: options.embeddingConfig,
    ...(options.offlineMode !== undefined ? { offlineMode: options.offlineMode } : {}),
    selectCandidates: (results, n) => {
      const gatedVectorResults = selectRelevantNovelVectorResults(results, n)
      if (results.length - gatedVectorResults.length > 0) {
        if (options.buildSession) {
          options.buildSession.recordTruncated("vector-context", "compressible", results.length, gatedVectorResults.length)
        } else if (gapsActive && gapSink) {
          gapSink.push({
            type: "truncated",
            ref: "vector-context",
            reason: "tier_compressible",
            originalLength: results.length,
            retainedLength: gatedVectorResults.length,
          })
        }
      }
      return gatedVectorResults
    },
  })
  return hits.map((hit) => ({
    title: hit.title,
    snippet: hit.snippet,
    path: hit.path,
    ...(hit.vr?.embedding ? { embedding: hit.vr.embedding } : {}),
  }))
}

function propagateGraphTruncation(
  graph: unknown,
  scoredCount: number,
  retainedCount: number,
  options?: Pick<ContextRetrievalOptions, "buildSession">,
): string {
  const meta = graph as {
    truncated?: boolean
    originalCount?: number
    retainedCount?: number
    truncationReason?: string
  }
  const downstreamTruncated = meta?.truncated === true
  const sliceTruncated = scoredCount > retainedCount
  if (!downstreamTruncated && !sliceTruncated) return ""

  const originalCount = downstreamTruncated
    ? Math.max(meta.originalCount ?? scoredCount, scoredCount)
    : scoredCount
  const effectiveRetained = downstreamTruncated
    ? Math.min(meta.retainedCount ?? retainedCount, retainedCount)
    : retainedCount
  const state = buildGraphTruncationState({
    truncated: true,
    stage: "graph_nodes",
    originalCount,
    retainedCount: effectiveRetained,
    reason: meta?.truncationReason ?? (downstreamTruncated ? "downstream_graph_truncated" : "top_k_cap"),
  })

  if (options?.buildSession) {
    options.buildSession.recordTruncated(
      "graphSearchResults",
      "compressible",
      state.originalCount,
      state.retainedCount,
    )
  } else if (gapsActive && gapSink) {
    gapSink.push({
      type: "truncated",
      ref: "graphSearchResults",
      reason: "tier_compressible",
      originalLength: state.originalCount,
      retainedLength: state.retainedCount,
    })
  }
  return formatGraphTruncationNotice(state)
}

async function rerankGraphContextNodes<T extends { title: string; snippet: string; relevance: number }>(
  task: string,
  slicedNodes: readonly T[],
  options?: Pick<ContextRetrievalOptions, "offlineMode" | "llmConfig" | "rerankConfig">,
): Promise<readonly T[]> {
  const graphRerankConfig = options?.rerankConfig ?? getWikiStorePort().getState().rerankConfig
  const wantsLocalRust = (graphRerankConfig?.enabled === false || graphRerankConfig?.recipe === "local") && isTauri()
  return rerankCandidates(
    task,
    slicedNodes.map((node, index) => ({
      id: `graph:${index}:${node.title}`,
      title: node.title,
      snippet: node.snippet,
      source: "graph_context",
      relevance: node.relevance,
    })),
    {
      topK: 10,
      purpose: "用于补充图谱关联上下文，优先保留和当前任务最直接相关的关联节点。",
      ...(wantsLocalRust ? { useLocalRustRerank: true } : {}),
      ...(options?.offlineMode !== undefined ? { offlineMode: options.offlineMode } : {}),
      ...(options?.llmConfig !== undefined ? { llmConfig: options.llmConfig } : {}),
      ...(graphRerankConfig !== undefined ? { rerankConfig: graphRerankConfig } : {}),
    },
  ).catch((err: unknown) => {
    logger.warn("ContextRetrieval", "graph context rerank failed, falling back to unreranked nodes", { error: String(err) })
    return slicedNodes
  }) as Promise<readonly T[]>
}

export async function searchGraphRelevantContent(
  pp: string,
  task: string,
  _chapterNumber: number | undefined,
  options?: Pick<
    ContextRetrievalOptions,
    "recordGap" | "buildSession" | "offlineMode" | "llmConfig" | "rerankConfig" | "embeddingConfig"
  >,
): Promise<string> {
  try {
    const { buildRetrievalGraph, getRelatedNodes } = await import("@/lib/graph-relevance")
    const graph = await buildRetrievalGraph(pp)
    if (graph.nodes.size === 0) return ""

    const tokens = tokenizeQuery(task)
    const candidateNames = new Set<string>()
    for (const token of tokens) {
      if (token.length >= 2) candidateNames.add(token)
    }

    const nextNames = new Set<string>()
    const seedNames = Array.from(candidateNames)
    for (const [, node] of graph.nodes) {
      if (node.title.length >= 2 && task.includes(node.title)) {
        nextNames.add(node.title)
        nextNames.add(node.id)
      } else if (node.id.length >= 2 && task.includes(node.id)) {
        nextNames.add(node.title)
        nextNames.add(node.id)
      }
      for (let i = 0; i < seedNames.length; i++) {
        const name = seedNames[i]
        if (node.title.includes(name) || node.id.includes(name)) {
          nextNames.add(node.title)
          nextNames.add(node.id)
          break
        }
      }
    }
    const allNames = [...candidateNames, ...nextNames]
    const communityPromise = (async (): Promise<string> => {
      try {
        const { searchCommunitySummaries } = await import("../memory/community-summary")
        const rawCommunity =
          options?.embeddingConfig !== undefined || options?.offlineMode !== undefined
            ? await searchCommunitySummaries(
                pp,
                task,
                3,
                options?.embeddingConfig,
                options?.offlineMode !== undefined ? { offlineMode: options.offlineMode } : undefined,
              )
            : await searchCommunitySummaries(pp, task, 3)
        if (!rawCommunity) return ""
        const fw = sanitizeContextWithFirewall(rawCommunity, { sourceType: "community_summary" })
        return fw.strippedCount > 0 ? fw.sanitizedText : rawCommunity
      } catch (err) {
        logDegradation("community summary vector search failed, skipping", err, { retrievalFailed: true })
        recordRetrievalGap(options, "graphSearchResults:community", "datasource_error")
        return ""
      }
    })()

    const [scoredNodes, communityResults] = await Promise.all([
      collectGraphScoredSnippets(
        graph,
        allNames,
        { getRelatedNodes, readFile },
        {
          onReadError: () => {
            logger.warn("ContextEngine", "silent-degrade: 降级返回空值（吞错已标记）", { line: 2433 })
          },
        },
      ),
      communityPromise,
    ])
    const slicedNodes = scoredNodes.slice(0, 10)
    const topNodes = await rerankGraphContextNodes(task, slicedNodes, options)

    const safeNodes = sanitizeRetrievalBatchWithFirewall(
      topNodes.map((n) => ({ ...n, source: "graph" })),
    ).items
    const nodeResults = safeNodes.length > 0
      ? safeNodes.map((n) => `- 【${n.title}】(关联度 ${n.relevance}): ${n.snippet}`).join("\n")
      : ""

    const truncationNotice = propagateGraphTruncation(graph, scoredNodes.length, slicedNodes.length, options)
    return [nodeResults, communityResults, truncationNotice].filter(Boolean).join("\n")
  } catch (err) {
    logDegradation("graph retrieval failed, degrading to empty", err, { retrievalFailed: true })
    recordRetrievalGap(options, "graphSearchResults", "datasource_error")
    return ""
  }
}

export async function loadHardInjectForContextBuild(params: {
  pp: string
  task: string
  chapterNumber?: number
  novelConfig: NovelConfig
  options: ContextRetrievalOptions
  hardInjectCapChars?: number
  resolvedReferencePackPath?: string
  resolveReferencePackPath: (projectPath: string, explicit?: string) => Promise<string | undefined>
}): Promise<DualTrackResult | null> {
  return loadHardInjectForContextBuildImpl(params, resolveTrustGrades)
}
