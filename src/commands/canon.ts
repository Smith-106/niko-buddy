/**
 * Canon 知识图谱 IPC 包装层 — 对应 Rust `canon_*` 命令，提供静态可审计的强类型封装。
 */
import { invoke } from "@tauri-apps/api/core"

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
} from "@/lib/novel"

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
}

/** 边类别 DTO（对齐 Rust `EdgeKind` snake_case 序列化，同源复用 `@/lib/novel`）。 */
export type CanonEdgeKindDto = CanonEdgeKind

/** 事实认知模态 DTO（对齐 Rust `Modality` snake_case 序列化，同源复用 `@/lib/novel`）。 */
export type CanonModalityDto = CanonModality

/** 人物弧光阶段 DTO（对齐 Rust `ArcStage` snake_case 序列化，同源复用 `ArcStage`）。 */
export type CanonArcStageDto = ArcStage

/** `canon_query` 过滤条件 DTO（对齐 Rust `CanonEdgeFilter`，同源复用 `CanonEdgeFilter`）。 */
export type CanonEdgeFilterDto = CanonEdgeFilter

/** `canon_query` / `canon_get_revision` / `canon_supersede_edges` 中的边 DTO（同源复用 `RawCanonEdge`）。 */
export type CanonEdgeDto = RawCanonEdge

/** 批量 upsert `canon_entities` 并刷新检索索引。 */
export async function canonUpsertEntities(
  projectId: string,
  entities: CanonEntityUpsertDto[],
): Promise<CanonUpsertEntitiesResponse> {
  return invoke<CanonUpsertEntitiesResponse>("canon_upsert_entities", {
    projectId,
    entities,
  })
}

/** 查询当前项目持久化正典图谱的最大修订版本号。 */
export async function canonGetRevision(projectId: string): Promise<CanonQueryResponse> {
  return invoke<CanonQueryResponse>("canon_get_revision", { projectId })
}

/** 持久化保存双写对账分歧追踪 JSON。 */
export async function canonSaveDivergenceTrace(
  projectId: string,
  traceJson: string,
): Promise<void> {
  return invoke<void>("canon_save_divergence_trace", { projectId, traceJson })
}

/** 读取最近一次双写对账分歧追踪 JSON。 */
export async function canonLoadDivergenceTrace(projectId: string): Promise<string> {
  return invoke<string>("canon_load_divergence_trace", { projectId })
}

/** 按条件查询正典图谱边集合。 */
export async function canonQuery(
  projectId: string,
  filter: CanonEdgeFilterDto,
): Promise<CanonQueryResponse> {
  return invoke<CanonQueryResponse>("canon_query", { projectId, filter })
}

/** 批量条件查询正典图谱（对应 Rust `canon_query_batch`）。 */
export async function canonQueryBatch(
  projectId: string,
  filters: CanonEdgeFilterDto[],
): Promise<CanonQueryBatchResponse> {
  return invoke<CanonQueryBatchResponse>("canon_query_batch", { projectId, filters })
}

/** 写入一笔正典章节事件（episode）。 */
export async function canonIngestEpisode(
  projectId: string,
  episode: CanonEpisodeDto,
): Promise<CanonWriteResponse> {
  return invoke<CanonWriteResponse>("canon_ingest_episode", { projectId, episode })
}

/** 按超代规则封顶旧边并写入新边。 */
export async function canonSupersedeEdges(
  projectId: string,
  request: CanonSupersedeRequestDto,
): Promise<CanonSupersedeResponse> {
  return invoke<CanonSupersedeResponse>("canon_supersede_edges", {
    projectId,
    request,
  })
}
