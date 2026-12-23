/**
 * Canon 知识图谱 IPC 包装层 — 对应 Rust `canon_*` 命令，提供静态可审计的强类型封装。
 */
import {
  invokeTyped,
  type CanonEdge as GeneratedCanonEdge,
  type CanonEdgeFilter as GeneratedCanonEdgeFilter,
  type CanonEntity as GeneratedCanonEntity,
  type CanonEpisode as GeneratedCanonEpisode,
  type CanonQueryResponse as GeneratedCanonQueryResponse,
  type SupersedeRequest as GeneratedCanonSupersedeRequest,
} from "@/lib/tauri-ipc-contracts.generated"

import type {
  ArcStage,
  CanonArcClosureDto,
  CanonBeatHitDto,
  CanonClosureStateDto,
  CanonConflictCaliberDto,
  CanonEdgeFilter,
  CanonEdgeKind,
  CanonEntityUpsertDto,
  CanonEpisodeDto,
  CanonFactsKnownByResponse,
  CanonModality,
  CanonNarrativeModeDto,
  CanonQueryBatchResponse,
  CanonQueryResponse,
  CanonSupersedeRequestDto,
  CanonSupersedeResponse,
  CanonSupersedeResultDto,
  CanonUpsertEntitiesResponse,
  CanonWriteResponse,
  RawCanonEdge,
} from "@/types/canon-wire"

export type {
  CanonArcClosureDto,
  CanonBeatHitDto,
  CanonClosureStateDto,
  CanonConflictCaliberDto,
  CanonEntityUpsertDto,
  CanonEpisodeDto,
  CanonFactsKnownByResponse,
  CanonNarrativeModeDto,
  CanonQueryBatchResponse,
  CanonQueryResponse,
  CanonSupersedeRequestDto,
  CanonSupersedeResponse,
  CanonSupersedeResultDto,
  CanonUpsertEntitiesResponse,
  CanonWriteResponse,
  RawCanonEdge,
}

/** 边类别 DTO（对齐 Rust `EdgeKind` snake_case 序列化，同源复用 `@/types/canon-wire`）。 */
export type CanonEdgeKindDto = CanonEdgeKind

/** 事实认知模态 DTO（对齐 Rust `Modality` snake_case 序列化，同源复用 `@/lib/novel`）。 */
export type CanonModalityDto = CanonModality

/** 人物弧光阶段 DTO（对齐 Rust `ArcStage` snake_case 序列化，同源复用 `ArcStage`）。 */
export type CanonArcStageDto = ArcStage

/** `canon_query` 过滤条件 DTO（对齐 Rust `CanonEdgeFilter`，同源复用 `CanonEdgeFilter`）。 */
export type CanonEdgeFilterDto = CanonEdgeFilter

/** `canon_query` / `canon_get_revision` / `canon_supersede_edges` 中的边 DTO（同源复用 `RawCanonEdge`）。 */
export type CanonEdgeDto = RawCanonEdge

function toWireCanonEntity(entity: CanonEntityUpsertDto): GeneratedCanonEntity {
  return {
    ...entity,
    ...(entity.arc_fundamentals !== undefined ? { arc_fundamentals: entity.arc_fundamentals } : {}),
    ...(entity.craft_meta !== undefined ? { craft_meta: entity.craft_meta } : {}),
  } as GeneratedCanonEntity
}

function toWireCanonEdge(edge: RawCanonEdge): GeneratedCanonEdge {
  return {
    ...edge,
  } as GeneratedCanonEdge
}

function fromWireCanonEdge(edge: GeneratedCanonEdge): RawCanonEdge {
  return { ...edge }
}

function fromWireQueryResponse(res: GeneratedCanonQueryResponse): CanonQueryResponse {
  return {
    edges: Array.isArray(res?.edges) ? res.edges.map(fromWireCanonEdge) : [],
    total: res?.total ?? 0,
    max_revision: res?.max_revision ?? 0,
  }
}

function toWireEdgeFilter(filter: CanonEdgeFilterDto): GeneratedCanonEdgeFilter {
  return { ...filter }
}

function toWireCanonEpisode(episode: CanonEpisodeDto): GeneratedCanonEpisode {
  const {
    narrative_stage,
    summary,
    digest,
    beat_hits,
    tension_curve,
    arc_closure,
    narrative_mode,
    archived,
    ...rest
  } = episode
  return {
    ...rest,
    ...(narrative_stage != null ? { narrative_stage } : {}),
    ...(summary != null ? { summary } : {}),
    ...(digest != null ? { digest } : {}),
    ...(beat_hits != null ? { beat_hits } : {}),
    ...(tension_curve != null ? { tension_curve } : {}),
    ...(arc_closure != null ? { arc_closure } : {}),
    ...(narrative_mode != null ? { narrative_mode } : {}),
    ...(archived != null ? { archived } : {}),
  }
}

function toWireSupersedeRequest(request: CanonSupersedeRequestDto): GeneratedCanonSupersedeRequest {
  return {
    ...request,
    old_edge_ids: request.old_edge_ids,
    new_edges: request.new_edges.map(toWireCanonEdge),
    cap_chapter: request.cap_chapter,
  }
}

/** 批量 upsert `canon_entities` 并刷新检索索引。 */
export async function canonUpsertEntities(
  projectId: string,
  entities: CanonEntityUpsertDto[],
): Promise<CanonUpsertEntitiesResponse> {
  return invokeTyped("canon_upsert_entities", {
    projectId,
    entities: entities.map(toWireCanonEntity),
  })
}

/** 查询当前项目持久化正典图谱的最大修订版本号。 */
export async function canonGetRevision(projectId: string): Promise<CanonQueryResponse> {
  return fromWireQueryResponse(await invokeTyped("canon_get_revision", { projectId }))
}

/** 持久化保存双写对账分歧追踪 JSON。 */
export async function canonSaveDivergenceTrace(
  projectId: string,
  traceJson: string,
): Promise<void> {
  return invokeTyped("canon_save_divergence_trace", { projectId, traceJson })
}

/** 读取最近一次双写对账分歧追踪 JSON。 */
export async function canonLoadDivergenceTrace(projectId: string): Promise<string> {
  return invokeTyped("canon_load_divergence_trace", { projectId })
}

/** 按条件查询正典图谱边集合。 */
export async function canonQuery(
  projectId: string,
  filter: CanonEdgeFilterDto,
): Promise<CanonQueryResponse> {
  return fromWireQueryResponse(
    await invokeTyped("canon_query", {
      projectId,
      filter: toWireEdgeFilter(filter),
    }),
  )
}

/** 批量条件查询正典图谱（对应 Rust `canon_query_batch`）。 */
export async function canonQueryBatch(
  projectId: string,
  filters: CanonEdgeFilterDto[],
): Promise<CanonQueryBatchResponse> {
  const res = await invokeTyped("canon_query_batch", {
    projectId,
    filters: filters.map(toWireEdgeFilter),
  })
  return {
    results: res.results.map((group) => group.map(fromWireCanonEdge)),
    totals: res.totals,
    max_revision: res.max_revision,
  }
}

/** 写入一笔正典章节事件（episode）。 */
export async function canonIngestEpisode(
  projectId: string,
  episode: CanonEpisodeDto,
): Promise<CanonWriteResponse> {
  return invokeTyped("canon_ingest_episode", {
    projectId,
    episode: toWireCanonEpisode(episode),
  })
}

/** 按超代规则封顶旧边并写入新边。 */
export async function canonSupersedeEdges(
  projectId: string,
  request: CanonSupersedeRequestDto,
): Promise<CanonSupersedeResponse> {
  return invokeTyped("canon_supersede_edges", {
    projectId,
    request: toWireSupersedeRequest(request),
  })
}

/** `canon_search` 单条命中 Wire DTO（Option<T> 字段标注 `| null`）。 */
export interface CanonSearchHitDto {
  id: string
  kind: string
  entity_type: string
  title: string
  snippet: string
  reference_chapter?: number | null
  score: number
  temporal_status?: string | null
}

/** `canon_search` 原始 Wire DTO（对齐 Rust `CanonSearchResponse`）。 */
export interface CanonSearchResponseDto {
  hits: CanonSearchHitDto[]
  cache_hit: boolean
  max_revision: number
  graph_truncated?: boolean
  truncation_reason?: string | null
  degraded?: boolean
  temporal_index_status?: string | null
}

/** 规范化后的 `canon_search` 返回（`null` 已归一为 `undefined`）。 */
export interface CanonSearchResult {
  hits: Array<{
    id: string
    kind: string
    entity_type: string
    title: string
    snippet: string
    reference_chapter?: number
    score: number
    temporal_status?: string
  }>
  cache_hit: boolean
  max_revision: number
  graph_truncated: boolean
  truncation_reason?: string
  degraded: boolean
  temporal_index_status?: "verified" | "unavailable"
}

export interface CanonSearchOptions {
  entityType?: string
  chapterMin?: number
  chapterMax?: number
  limit?: number
  budgetMs?: number
  /** 可选查询语义向量（透传至 Rust `canon_search` -> `recall_canon_vectors` 做 RRF 融合）。 */
  queryEmbedding?: number[]
  /** 是否保留故事内已失效边（历史正史回忆）。 */
  includeStoryInvalidated?: boolean
  /** 严格双时态模式：双时态边索引不可用时 Fail-Closed 抛错。 */
  strictBitemporal?: boolean
}

function normalizeCanonSearchResponse(raw: CanonSearchResponseDto): CanonSearchResult {
  const status = raw.temporal_index_status === "unavailable" || raw.temporal_index_status === "verified"
    ? raw.temporal_index_status
    : undefined
  return {
    hits: (raw.hits ?? []).map((h) => ({
      id: h.id,
      kind: h.kind,
      entity_type: h.entity_type,
      title: h.title,
      snippet: h.snippet,
      reference_chapter: h.reference_chapter ?? undefined,
      score: h.score,
      ...(h.temporal_status ? { temporal_status: h.temporal_status } : {}),
    })),
    cache_hit: Boolean(raw.cache_hit),
    max_revision: raw.max_revision,
    graph_truncated: Boolean(raw.graph_truncated),
    truncation_reason: raw.truncation_reason == null ? undefined : raw.truncation_reason,
    degraded: Boolean(raw.degraded),
    ...(status ? { temporal_index_status: status } : {}),
  }
}

/** 调用 Rust `canon_search`（FTS + 可选 `canon_vectors` 向量 RRF + 默认 500ms 图检索硬预算与显式截断声明）。 */
export async function canonSearch(
  projectId: string,
  query: string,
  options: CanonSearchOptions = {},
): Promise<CanonSearchResult> {
  const raw = await invokeTyped("canon_search", {
    projectId,
    query,
    entityType: options.entityType ?? null,
    chapterMin: options.chapterMin ?? null,
    chapterMax: options.chapterMax ?? null,
    limit: options.limit ?? null,
    budgetMs: options.budgetMs ?? null,
    ...(options.queryEmbedding !== undefined ? { queryEmbedding: options.queryEmbedding } : {}),
    ...(options.includeStoryInvalidated !== undefined ? { includeStoryInvalidated: options.includeStoryInvalidated } : {}),
    ...(options.strictBitemporal !== undefined ? { strictBitemporal: options.strictBitemporal } : {}),
  })
  return normalizeCanonSearchResponse(raw)
}

/** `canon_rerank_local` 输入候选 Wire DTO。 */
export interface CanonRerankLocalCandidateDto {
  id: string
  title: string
  snippet: string
  source?: string | null
  path?: string | null
  /** 可选候选语义嵌入向量（与 `queryEmbedding` 同维时触发 Hybrid BM25+Dense 余弦语义重排）。 */
  embedding?: number[] | null
}

/** `canon_rerank_local` 本地重排离线诊断 Wire DTO（纯 Rust 词法后端，不含 ONNX Runtime）。 */
export interface CanonRerankLocalModelProbeDto {
  local_files_only: boolean
  model_path?: string | null
  model_exists: boolean
  manifest_exists: boolean
  backend: string
  onnx_runtime_available?: boolean
  note?: string | null
}

/** `canon_rerank_local` 单条候选打分明细 Wire DTO。 */
export interface CanonRerankLocalScoredItemDto {
  id: string
  score: number
  scored: boolean
  best_window_index: number
}

/** `canon_rerank_local` 原始 Wire DTO。 */
export interface CanonRerankLocalResponseDto {
  ordered_ids: string[]
  items: CanonRerankLocalScoredItemDto[]
  partial: boolean
  scored_count: number
  provider: string
  model_probe: CanonRerankLocalModelProbeDto
}

/** 规范化后的本地重排响应（`model_path: null` 归一为 `undefined`）。 */
export interface CanonRerankLocalResult {
  ordered_ids: string[]
  items: CanonRerankLocalScoredItemDto[]
  partial: boolean
  scored_count: number
  provider: string
  model_probe: {
    local_files_only: boolean
    model_path?: string
    model_exists: boolean
    manifest_exists: boolean
    backend: string
    onnx_runtime_available: boolean
    note?: string
  }
}

export interface CanonRerankLocalRequest {
  query: string
  candidates: CanonRerankLocalCandidateDto[]
  modelPath?: string
  timeoutMs?: number
  localFilesOnly?: boolean
  /** 可选查询语义嵌入向量（存在且与候选 `embedding` 维度匹配时触发 Hybrid 语义+BM25 重排）。 */
  queryEmbedding?: number[] | null
}

function normalizeCanonRerankLocalResponse(
  raw: CanonRerankLocalResponseDto,
): CanonRerankLocalResult {
  const probe = raw.model_probe
  return {
    ordered_ids: raw.ordered_ids ?? [],
    items: raw.items ?? [],
    partial: Boolean(raw.partial),
    scored_count: raw.scored_count ?? 0,
    provider: raw.provider,
    model_probe: {
      local_files_only: Boolean(probe?.local_files_only),
      model_path: probe?.model_path == null ? undefined : probe.model_path,
      model_exists: Boolean(probe?.model_exists),
      manifest_exists: Boolean(probe?.manifest_exists),
      backend: probe?.backend ?? "rust_sliding_window_lexical",
      onnx_runtime_available: Boolean(probe?.onnx_runtime_available),
      note: probe?.note == null ? undefined : probe.note,
    },
  }
}

/** 调用 Rust `canon_rerank_local`（512-token 滑窗 max-pooling + 离线本地模型探针）。 */
export async function canonRerankLocal(
  request: CanonRerankLocalRequest,
): Promise<CanonRerankLocalResult> {
  const raw = await invokeTyped("canon_rerank_local", {
    query: request.query,
    candidates: request.candidates.map((c) => ({
      id: c.id,
      title: c.title,
      snippet: c.snippet,
      source: c.source ?? null,
      path: c.path ?? null,
      ...(c.embedding !== undefined ? { embedding: c.embedding } : {}),
    })),
    modelPath: request.modelPath ?? null,
    timeoutMs: request.timeoutMs ?? null,
    localFilesOnly: request.localFilesOnly ?? null,
    ...(request.queryEmbedding !== undefined ? { queryEmbedding: request.queryEmbedding } : {}),
  })
  return normalizeCanonRerankLocalResponse(raw)
}
