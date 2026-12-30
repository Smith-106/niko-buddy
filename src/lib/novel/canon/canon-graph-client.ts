/**
 * canon-graph-client.ts — Canon 图投影薄客户端（T14 / F-13）。
 *
 * 封装 T13 IPC invoke（canon_query / canon_query_batch / canon_facts_known_by），
 * 向上层（T25/T33 五角色共用读出口）提供投影后的 TS API。
 *
 * ## 禁句柄外泄（POV 防泄密地基）
 *   投影严格 allowlist：只把安全语义字段升为 camelCase 的 `CanonFact`，
 *   绝不拷贝认知轴内部句柄 `known_by`（谁知晓该事实）与写路径幂等键 `digest`。
 *   这两个字段是内部句柄，一旦外泄到读出口，五角色即可借此重建他人的认知图 → POV 泄密。
 *   `assertNoHandleLeak` 作为运行时兜底断言（defense-in-depth）：任何投影产物
 *   含 `known_by`/`digest` 即抛错——即使在 Tauri 未加载的纯单测环境也能守护读出口契约。
 *
 * ## 契约约定（与 T13 / Rust 对齐）
 *   - 命令名 snake_case；Tauri v2 顶层参数 camelCase（project_id → projectId）。
 *   - 嵌套 filter / 响应体走 serde snake_case，与 Rust `CanonEdgeFilter` / `CanonEdge` 对齐。
 *   - 多项目契约：单库查询，无跨库 join；`max_revision` 由 TS 侧缓存失效判定使用（本文件只透传响应）。
 *
 * 遵循 Niko Buddy CLAUDE.md：纯客户端封装，零 LLM、零副作用；Draft-first 不适用。
 */

import {
  invokeTyped,
  type TauriIpcCommandArgs,
  type TauriIpcCommandResult,
} from "@/lib/tauri-ipc-contracts.generated"
import { isTauri } from "@/lib/platform"
import { logger, toErrorMessage } from "@/lib/utils"

/**
 * B2 宿主解耦（P0-6）：Tauri invoke 安全壳。
 *
 * 非 Tauri 宿主（Node 无头 / 纯单测 / 离线回放）下 invoke 直接抛，
 * 调用侧此前无降级。上层（context-engine 三源并发）已对空结果优雅降级，
 * 故此处失败只 warn + 抛由调用方形状决定的空值，不阻断装配。
 *
 * B5 对账说明：本函数是字面量命令名的**唯一中转点**——4 条 canon 命令的字面量
 * 均在本文件调用点逐条写出（对账扫描器以首实参字面量计入 wired），变量 `command`
 * 只是透传，不引入新的动态命令源（见 DYNAMIC_INVOKE_SITES 登记）。
 */
type CanonReadCommand =
  | "canon_facts_known_by"
  | "canon_query"
  | "canon_query_episodes"
  | "canon_search"

async function invokeCanon<K extends CanonReadCommand>(
  command: K,
  args: TauriIpcCommandArgs<K>,
  fallback: TauriIpcCommandResult<K>,
): Promise<TauriIpcCommandResult<K>> {
  try {
    return await (invokeTyped as (cmd: K, payload: TauriIpcCommandArgs<K>) => Promise<TauriIpcCommandResult<K>>)(
      command,
      args,
    )
  } catch (err) {
    // DEF-009: Tauri 宿主运行时 IPC/DB 异常必须 fail-closed 抛错，避免下游把故障误判为合法空结果；
    // 仅在非 Tauri 宿主（Node 无头/纯单测）下降级为空结果。
    if (isTauri()) {
      logger.error("canon-graph-client", `${command} failed in Tauri runtime`, {
        command,
        error: toErrorMessage(err),
      })
      throw err
    }
    logger.warn("canon-graph-client", `${command} unavailable; falling back to empty result`, {
      command,
      error: toErrorMessage(err),
    })
    return fallback
  }
}

import {
  CANON_EDGE_KINDS,
  CANON_MODALITIES,
  normalizeEdgeKind,
  normalizeModality,
  type CanonEdgeFilter,
  type CanonEdgeKind,
  type CanonFactsKnownByResponse,
  type CanonModality,
  type CanonQueryBatchResponse,
  type CanonQueryResponse,
  type RawCanonEdge,
} from "./canon-wire-types"

import {
  filterFactsByEvidenceSpan,
  formatEvidenceSpanRef,
  locateEvidenceSpan,
  normalizeEvidenceSpan,
  type EvidenceSpan,
  type EvidenceSpanQuery,
} from "../review/projection-audit"

export {
  CANON_EDGE_KINDS,
  CANON_MODALITIES,
  normalizeEdgeKind,
  normalizeModality,
  filterFactsByEvidenceSpan,
  formatEvidenceSpanRef,
  locateEvidenceSpan,
}
export type { CanonEdgeFilter, CanonEdgeKind, CanonModality, RawCanonEdge, EvidenceSpan, EvidenceSpanQuery }

/** canon_query / canon_facts_known_by 原始响应（同源别名）。 */
export type CanonQueryResponseRaw = CanonQueryResponse

/** canon_facts_known_by 分页原始响应（P1-1：offset/limit/total，同源别名）。 */
export type CanonFactsKnownByResponseRaw = CanonFactsKnownByResponse

/** canon_query_batch 原始响应（多查询单 invoke，同源别名）。 */
export type CanonQueryBatchResponseRaw = CanonQueryBatchResponse

/**
 * 投影后的安全读出口事实（camelCase）。
 *
 * **不含** `knownBy` / `digest` —— 这两个内部句柄被投影层剥离（见 `projectEdge`）。
 * T25/T33 五角色只通过此类型消费 canon 事实，确保 POV 防泄密地基不被击穿。
 */
export interface CanonFact {
  id: string
  sourceId: string
  targetId: string
  predicate: string
  edgeKind: CanonEdgeKind
  validAt?: number | null
  invalidAt?: number | null
  referenceTime?: number | null
  revealedAt?: number | null
  confidence?: number | null
  sourceChapter?: number | null
  beatLabel?: string | null
  beatHit?: boolean | null
  foreshadowPlantedAt?: number | null
  hookType?: string | null
  payoffChapter?: number | null
  archived: boolean
  /** 认知模态（落点①）：assertive/belief/hypothesis/retconned。 */
  modality?: CanonModality | null
  /** 写入该边的写尝试 revision（attempt-count）。 */
  recordedRevision?: number | null
  /** MOD-16：可选章节段落级原文偏移溯源字段。 */
  evidenceSpan?: EvidenceSpan | null
}

/**
 * 内部句柄集合：绝不允许出现在投影读出口（`CanonFact`）。
 * - `known_by`：POV 认知轴句柄（谁知晓），外泄即 POV 泄密（F-13）。
 * - `digest`：写路径幂等键，内部句柄。
 */
export const FORBIDDEN_HANDLE_KEYS = ["known_by", "digest"] as const

/**
 * 禁句柄外泄断言（POV 防泄密兜底）。
 *
 * 抛错若：投影对象含 `known_by`/`digest` 键、或为 null / 非普通对象 / 数组。
 * 即使 Tauri 未加载（纯单测），也可直接调用以守护读出口契约不被击穿。
 */
export function assertNoHandleLeak(fact: unknown): asserts fact is CanonFact {
  if (fact === null || typeof fact !== "object" || Array.isArray(fact)) {
    throw new Error("[canon-graph-client] 投影产物不是普通对象，疑似句柄外泄")
  }
  const obj = fact as Record<string, unknown>
  for (const key of FORBIDDEN_HANDLE_KEYS) {
    if (key in obj) {
      throw new Error(
        `[canon-graph-client] 禁句柄外泄断言失败：投影读出口含内部句柄 "${key}"（POV 防泄密）`,
      )
    }
  }
}

/**
 * 单条边投影：把 `RawCanonEdge` 升为安全 `CanonFact`（allowlist，剥离 `known_by`/`digest`）。
 * 返回前立即经 `assertNoHandleLeak` 守护，任何句柄外泄都会被即时拦下。
 */
export function projectEdge(raw: RawCanonEdge): CanonFact {
  const rawRecord = raw as Record<string, unknown>
  const evidenceSpan = normalizeEvidenceSpan(rawRecord.evidence_span ?? rawRecord.evidenceSpan)
  const fact: CanonFact = {
    id: raw.id,
    sourceId: raw.source_id,
    targetId: raw.target_id,
    predicate: raw.predicate,
    edgeKind: normalizeEdgeKind(raw.edge_kind),
    validAt: raw.valid_at ?? null,
    invalidAt: raw.invalid_at ?? null,
    referenceTime: raw.reference_time ?? null,
    revealedAt: raw.revealed_at ?? null,
    confidence: raw.confidence ?? null,
    sourceChapter: raw.source_chapter ?? null,
    beatLabel: raw.beat_label ?? null,
    beatHit: raw.beat_hit ?? null,
    foreshadowPlantedAt: raw.foreshadow_planted_at ?? null,
    hookType: raw.hook_type ?? null,
    payoffChapter: raw.payoff_chapter ?? null,
    archived: raw.archived ?? false,
    modality: normalizeModality(raw.modality),
    recordedRevision: raw.recorded_revision ?? null,
    ...(evidenceSpan ? { evidenceSpan } : {}),
  }
  assertNoHandleLeak(fact)
  return fact
}

/** 投影一批边（逐一 allowlist + 禁句柄外泄守护）。 */
export function projectEdges(raws: RawCanonEdge[]): CanonFact[] {
  return raws.map(projectEdge)
}

/**
 * 按 POV 认知轴取该角色已知事实（T13 `canon_facts_known_by` 投影封装）。
 *
 * @param projectId 项目 id（多项目契约：单库查询，无跨库 join）
 * @param characterId POV 角色 id（认知轴 filter `known_by`）
 * @param atChapter 世界时态截点（可选；仅返回该章仍有效的边）
 * @param includeInvalidated 召回已失效窗口边（"曾以为"）：true=保留 invalid_at<=章节 的边。
 *   用于 POV 精确归因（角色 X 曾以为…），剥离世界层投影限制。
 * @returns 投影后的安全 `CanonFact[]`（已剥离 `known_by`/`digest`）
 */
export async function getFactsKnownBy(
  projectId: string,
  characterId: string,
  atChapter?: number,
  includeInvalidated?: boolean,
): Promise<CanonFact[]> {
  return (
    await getFactsKnownByPaged(projectId, characterId, atChapter, includeInvalidated)
  ).facts
}

/**
 * 按 POV 认知轴取该角色已知事实（分页版；P1-1）。
 *
 * @param projectId 项目 id
 * @param characterId POV 角色 id（认知轴 filter `known_by`）
 * @param atChapter 世界时态截点（可选）
 * @param includeInvalidated 召回已失效窗口边（可选）
 * @param page 可选分页（offset/limit）；缺省 = 全量
 * @returns 投影后 `facts` + 服务端 `total` + `maxRevision`
 */
export async function getFactsKnownByPaged(
  projectId: string,
  characterId: string,
  atChapter?: number,
  includeInvalidated?: boolean,
  page?: { offset: number; limit: number },
): Promise<{ facts: CanonFact[]; total: number; maxRevision: number }> {
  const res = await invokeCanon("canon_facts_known_by", {
    projectId,
    pov: characterId,
    atChapter: atChapter ?? null,
    includeInvalidated: includeInvalidated ?? null,
    offset: page?.offset ?? null,
    limit: page?.limit ?? null,
  }, { edges: [], total: 0, max_revision: 0 })
  return {
    facts: projectEdges(res.edges),
    total: res.total,
    maxRevision: res.max_revision,
  }
}

/**
 * 结构化过滤查询（T13 `canon_query` 投影封装）。
 * @param projectId 项目 id
 * @param filter 边过滤条件（snake_case，契约同 Rust `CanonEdgeFilter`）
 */
export async function queryCanonEdges(
  projectId: string,
  filter: CanonEdgeFilter,
): Promise<CanonFact[]> {
  const res = await invokeCanon("canon_query", {
    projectId,
    filter,
  }, { edges: [], total: 0, max_revision: 0 })
  return projectEdges(res.edges)
}

/**
 * 按章节号查询 episodes（DEBT-20260621-30b supersede 分歧检测读路径）。
 * 返回该章 episode 行（含 ingest_log 去重语义）。
 *
 * v2.8 P1-2：支持可选分页（offset/limit）。缺省时保持旧行为（全量拉取）；
 * 分页时响应含 `total`（该章全量计数）供 UI 分页器使用。
 *
 * @param projectId 项目 id
 * @param chapterNumber 章节号
 * @param page 可选分页（offset/limit）；缺省 = 全量
 * @returns 该章 episode 行（含 digest 等内部字段，调用方自行处理）+ total + max_revision
 */
export async function queryEpisodesByChapter(
  projectId: string,
  chapterNumber: number,
  page?: { offset: number; limit: number },
): Promise<{ episodes: Array<{ id: string; chapter_number: number; entity_id: string; summary: string; digest: string }>; total: number; max_revision: number }> {
  const res = await invokeCanon("canon_query_episodes", {
    projectId,
    chapterNumber,
    offset: page?.offset ?? null,
    limit: page?.limit ?? null,
  }, { episodes: [], total: 0, max_revision: 0 })
  return {
    episodes: res.episodes.map((ep) => ({
      id: ep.id,
      chapter_number: ep.chapter_number,
      entity_id: ep.entity_id,
      summary: ep.summary ?? "",
      digest: ep.digest ?? "",
    })),
    total: res.total,
    max_revision: res.max_revision,
  }
}

/**
 * v2.8 P1-2：便捷筛选构造器（query_batch 批量筛选条件）。
 *
 * 把常见筛选意图（边类别/谓词/实体/认知轴/时态截点/分页）构造为
 * 与 Rust `CanonEdgeFilter` 契约一致的 snake_case filter，供
 * `queryCanonEdges` 使用。
 *
 * v2.8 P1-2：分页（offset/limit）随 filter 搭载（canon_query/batch 签名不变）。
 *
 * @param opts 筛选意图（全部可选；缺省 = 全量查询）
 */
export function buildCanonEdgeFilter(opts: {
  edgeKinds?: CanonEdgeKind[]
  predicates?: string[]
  entityIds?: string[]
  knownBy?: string
  validAtChapter?: number
  includeInvalidated?: boolean
  includeTxnRetracted?: boolean
  asOfTxnTime?: number
  archived?: boolean
  digest?: string[]
  limit?: number
  /** 分页偏移（0 基；与 limit 搭载实现服务端分页）。 */
  offset?: number
  maxRecordedRevision?: number
}): CanonEdgeFilter {
  return {
    known_by: opts.knownBy ?? null,
    valid_at_chapter: opts.validAtChapter ?? null,
    include_invalidated: opts.includeInvalidated ?? null,
    include_txn_retracted: opts.includeTxnRetracted ?? null,
    as_of_txn_time: opts.asOfTxnTime ?? null,
    edge_kinds: opts.edgeKinds ?? null,
    predicates: opts.predicates ?? null,
    entity_ids: opts.entityIds ?? null,
    archived: opts.archived ?? null,
    digest: opts.digest ?? null,
    limit: opts.limit ?? null,
    offset: opts.offset ?? null,
    max_recorded_revision: opts.maxRecordedRevision ?? null,
  }
}

/** Rust `CanonSearchHit` 的 snake_case 原始返回体。 */
export interface RawCanonSearchHit {
  id: string
  kind: string
  entity_type: string
  title: string
  snippet: string
  reference_chapter?: number | null
  score: number
  temporal_status?: string | null
}

/** Rust `CanonSearchResponse` 的原始返回体。 */
export interface CanonSearchResponseRaw {
  hits: RawCanonSearchHit[]
  cache_hit: boolean
  max_revision: number
  /** DEF-044: 后端召回/水化发生降级时为 true，提醒上层结果可能不完整。 */
  degraded?: boolean
  /** W0-8: 双时态边索引核验状态（`"verified"` | `"unavailable"`）。 */
  temporal_index_status?: string | null
}

/** 前端消费的 Canon 混合检索投影命中（F-13 边界：无 `known_by`/`digest`）。 */
export interface CanonSearchHit {
  id: string
  kind: string
  entityType: string
  title: string
  snippet: string
  referenceChapter?: number
  score: number
  temporalStatus?: string
  /** W0-8: 当后端返回 `temporal_index_status === "unavailable"` 时置 true，禁入 P0 高置信硬注入。 */
  temporalIndexUnavailable?: boolean
}

function mapRawCanonSearchHit(h: RawCanonSearchHit, temporalIndexUnavailable: boolean): CanonSearchHit {
  return {
    id: h.id,
    kind: h.kind,
    entityType: h.entity_type,
    title: h.title,
    snippet: h.snippet,
    ...(typeof h.reference_chapter === "number" ? { referenceChapter: h.reference_chapter } : {}),
    score: typeof h.score === "number" ? h.score : 0,
    ...(h.temporal_status ? { temporalStatus: h.temporal_status } : {}),
    ...(temporalIndexUnavailable ? { temporalIndexUnavailable: true } : {}),
  }
}

function buildCanonSearchArgs(
  projectPath: string,
  query: string,
  options?: Parameters<typeof searchCanonHybrid>[2],
): TauriIpcCommandArgs<"canon_search"> {
  return {
    projectId: projectPath,
    query: query.trim(),
    entityType: options?.entityType ?? null,
    chapterMin: options?.chapterMin ?? null,
    chapterMax: options?.chapterMax ?? null,
    limit: options?.limit ?? 8,
    ...(typeof options?.budgetMs === "number" ? { budgetMs: options.budgetMs } : {}),
    ...(options?.queryEmbedding ? { queryEmbedding: options.queryEmbedding } : {}),
    ...(options?.povCharacter?.trim() ? { povCharacter: options.povCharacter.trim() } : {}),
    ...(options?.includeStoryInvalidated !== undefined ? { includeStoryInvalidated: options.includeStoryInvalidated } : {}),
    ...(options?.strictBitemporal !== undefined ? { strictBitemporal: options.strictBitemporal } : {}),
  }
}

/**
 * 调用 Rust `canon_search`（FTS + LIKE 降级 + 可选 `recall_canon_vectors` 向量 RRF + 衰减 + 图预算 + 内存缓存）混合检索 Canon。
 * 非 Tauri 宿主或查询为空时优雅降级返回空数组。
 */
export async function searchCanonHybrid(
  projectPath: string,
  query: string,
  options?: {
    entityType?: string
    chapterMin?: number
    chapterMax?: number
    limit?: number
    budgetMs?: number
    queryEmbedding?: number[]
    /** 可选 POV 角色标识，透传 Rust 侧按 `known_by` 过滤（F-13：响应体不暴露 `known_by`）。 */
    povCharacter?: string
    /** W0-8: 是否允许返回故事内已失效边（历史正史回忆）。 */
    includeStoryInvalidated?: boolean
    /** W0-8: 严格双时态模式，边索引不可用时 Fail-Closed 抛错。 */
    strictBitemporal?: boolean
    /** 可选元数据回调：当 Rust 返回 `degraded`、`graph_truncated` 或 `temporal_index_status === "unavailable"` 时向上游报告检索缺口。 */
    onMeta?: (meta: {
      degraded: boolean
      graphTruncated: boolean
      truncationReason?: string | null
      temporalIndexStatus?: "verified" | "unavailable"
    }) => void
  },
): Promise<CanonSearchHit[]> {
  if (!projectPath.trim() || !query.trim()) {
    return []
  }
  const resp = await invokeCanon(
    "canon_search",
    buildCanonSearchArgs(projectPath, query, options),
    { hits: [], cache_hit: false, max_revision: 0, graph_truncated: false, truncation_reason: null, degraded: false },
  )
  const degraded = resp?.degraded === true
  const graphTruncated = resp?.graph_truncated === true
  const temporalIndexStatus =
    resp?.temporal_index_status === "unavailable" || resp?.temporal_index_status === "verified"
      ? resp.temporal_index_status
      : undefined
  const temporalIndexUnavailable = temporalIndexStatus === "unavailable"
  if (degraded || temporalIndexUnavailable) {
    logger.warn("canon-graph-client", "canon_search returned degraded partial result", {
      projectPath,
      hitCount: resp.hits?.length ?? 0,
      ...(temporalIndexStatus ? { temporalIndexStatus } : {}),
    })
  }
  if (degraded || graphTruncated || temporalIndexUnavailable) {
    options?.onMeta?.({
      degraded: degraded || temporalIndexUnavailable,
      graphTruncated,
      truncationReason: resp?.truncation_reason ?? null,
      ...(temporalIndexStatus ? { temporalIndexStatus } : {}),
    })
  }
  return (resp?.hits ?? []).map((h) => mapRawCanonSearchHit(h, temporalIndexUnavailable))
}

/**
 * MOD-16：按章节段落偏移范围检索带 `evidenceSpan` 的正典投影事实。
 */
export async function queryCanonFactsByEvidenceSpan(
  projectId: string,
  filter: CanonEdgeFilter,
  spanQuery: EvidenceSpanQuery,
): Promise<CanonFact[]> {
  const facts = await queryCanonEdges(projectId, filter)
  return filterFactsByEvidenceSpan(facts, spanQuery)
}

/** 双时态现实事务回滚返回结果（#196.10）。 */
export interface CanonRetractTransactionResult {
  retracted: number
  alreadyRetracted: number
  expiredAt: number
  maxRevision: number
}

/**
 * 封装 Rust `canon_retract_transaction` 双时态回滚 IPC（#196.10）：
 * 在重摄或改稿回滚时按 `edgeIds` 和/或 `chapterNumber` 写入现实事务轴 `expired_at`，
 * 保留故事区间供审计回溯，使最新现实视角默认过滤已撤回边。
 */
export async function retractCanonTransaction(
  projectId: string,
  options: {
    edgeIds?: string[]
    chapterNumber?: number
    txnTimeSecs?: number
  },
): Promise<CanonRetractTransactionResult> {
  const cleanedIds = options.edgeIds
    ?.map((id) => id.trim())
    .filter((id) => id.length > 0)
  const hasIds = Boolean(cleanedIds && cleanedIds.length > 0)
  const hasChapter = typeof options.chapterNumber === "number" && Number.isFinite(options.chapterNumber)
  if (!projectId.trim() || (!hasIds && !hasChapter)) {
    return { retracted: 0, alreadyRetracted: 0, expiredAt: 0, maxRevision: 0 }
  }
  try {
    const resp = await invokeTyped("canon_retract_transaction", {
      projectId,
      edgeIds: hasIds ? cleanedIds! : null,
      chapterNumber: hasChapter ? Math.trunc(options.chapterNumber!) : null,
      txnTimeSecs:
        typeof options.txnTimeSecs === "number" && Number.isFinite(options.txnTimeSecs)
          ? Math.trunc(options.txnTimeSecs)
          : null,
    })
    return {
      retracted: resp.retracted,
      alreadyRetracted: resp.already_retracted,
      expiredAt: resp.expired_at,
      maxRevision: resp.max_revision,
    }
  } catch (err) {
    if (isTauri()) {
      logger.error("canon-graph-client", "canon_retract_transaction failed in Tauri runtime", {
        projectId,
        error: toErrorMessage(err),
      })
      throw err
    }
    logger.warn("canon-graph-client", "canon_retract_transaction unavailable; returning noop result", {
      projectId,
      error: toErrorMessage(err),
    })
    return { retracted: 0, alreadyRetracted: 0, expiredAt: 0, maxRevision: 0 }
  }
}
