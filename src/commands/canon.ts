/**
 * Canon 知识图谱 IPC 包装层 — 对应 Rust `canon_*` 命令，提供静态可审计的强类型封装。
 */
import { invoke } from "@tauri-apps/api/core"

/** 边类别 DTO（对齐 Rust `EdgeKind` snake_case 序列化）。 */
export type CanonEdgeKindDto =
  | "world_fact"
  | "motivation"
  | "arc"
  | "foreshadow"
  | "hook"
  | "attribute"

/** 事实认知模态 DTO（对齐 Rust `Modality` snake_case 序列化）。 */
export type CanonModalityDto = "assertive" | "belief" | "hypothesis" | "retconned"

/** 人物弧光阶段 DTO（对齐 Rust `ArcStage` snake_case 序列化）。 */
export type CanonArcStageDto =
  | "ghost_exposed"
  | "refusal"
  | "commitment"
  | "active"
  | "crisis"
  | "climax"
  | "resolution"

/** 场景冲突口径 DTO（对齐 Rust `ConflictCaliber` snake_case 序列化）。 */
export type CanonConflictCaliberDto = "edgerton" | "gerke" | "snyder_long"

/** 叙事模式 DTO（对齐 Rust `NarrativeMode` snake_case 序列化）。 */
export type CanonNarrativeModeDto = "snyder_commercial" | "longform_padding"

/** 弧闭环状态 DTO（对齐 Rust `ClosureState` snake_case 序列化）。 */
export type CanonClosureStateDto = "open" | "closed"

/** Episode beat 命中子结构 DTO（对齐 Rust `BeatHit`）。 */
export interface CanonBeatHitDto {
  beat_type: string
  intensity: number
  position_ratio: number
  arc_id: string
  closure_state: CanonClosureStateDto
}

/** Episode 弧闭环快照子结构 DTO（对齐 Rust `ArcClosure`）。 */
export interface CanonArcClosureDto {
  arc_id: string
  state: CanonClosureStateDto
}

/** 写入 `canon_entities` 的实体 DTO（对齐 Rust `CanonEntity` v5）。 */
export interface CanonEntityUpsertDto {
  id: string
  type: string
  canonical_name: string
  first_seen_chapter: number
  valid_at?: number | null
  invalid_at?: number | null
  wish?: string[]
  motive?: string[]
  wma_action?: string[]
  mckee_ghost?: string | null
  mckee_conscious_desire?: string | null
  mckee_unconscious_need?: string | null
  mckee_empathy_core?: string | null
  arc_stage?: CanonArcStageDto | null
  arc_fundamentals?: Record<string, unknown> | null
  significant_details?: string[]
  visible_actions?: unknown[]
  craft_meta?: Record<string, unknown> | null
  archived?: boolean
  embedding_model?: string | null
  embedding_version?: string | null
}

/** `canon_query` 过滤条件 DTO（对齐 Rust `CanonEdgeFilter`）。 */
export interface CanonEdgeFilterDto {
  known_by?: string | null
  valid_at_chapter?: number | null
  include_invalidated?: boolean | null
  max_recorded_revision?: number | null
  edge_kinds?: CanonEdgeKindDto[] | null
  modalities?: CanonModalityDto[] | null
  predicates?: string[] | null
  entity_ids?: string[] | null
  archived?: boolean | null
  limit?: number | null
  offset?: number | null
  digest?: string[] | null
}

/** `canon_query` / `canon_get_revision` / `canon_supersede_edges` 中的边 DTO（对齐 Rust `CanonEdge`）。 */
export interface CanonEdgeDto {
  id: string
  source_id: string
  target_id: string
  predicate: string
  edge_kind: CanonEdgeKindDto
  valid_at?: number | null
  invalid_at?: number | null
  reference_time?: number | null
  known_by?: string[]
  revealed_at?: number | null
  confidence?: number | null
  source_chapter?: number | null
  digest?: string
  beat_label?: string | null
  modality?: CanonModalityDto
  beat_hit?: boolean | null
  foreshadow_planted_at?: number | null
  hook_type?: string | null
  payoff_chapter?: number | null
  archived?: boolean
  recorded_revision?: number | null
  created_at?: number | null
  expired_at?: number | null
}

/** `canon_query` 与 `canon_get_revision` 的 IPC 返回载荷。 */
export interface CanonQueryResponse {
  edges: CanonEdgeDto[]
  total: number
  max_revision: number
}

/** `canon_upsert_entities` 的 IPC 返回载荷。 */
export interface CanonUpsertEntitiesResponse {
  upserted: number
  max_revision: number
}

/** `canon_ingest_episode` 的 IPC 返回载荷。 */
export interface CanonWriteResponse {
  inserted: boolean
  max_revision: number
}

/** `canon_supersede_edges` 中的核心结果结构（对齐 Rust `SupersedeResult`）。 */
export interface CanonSupersedeResultDto {
  capped: number
  inserted: number
  missing?: string[]
  duplicate_skipped?: number
  conflict_notes?: string[]
}

/** `canon_supersede_edges` 的 IPC 返回载荷。 */
export interface CanonSupersedeResponse {
  result: CanonSupersedeResultDto
  max_revision: number
}

/** `canon_ingest_episode` 的事件请求载荷（对齐 Rust `CanonEpisode`）。 */
export interface CanonEpisodeDto {
  id: string
  chapter_number: number
  entity_id: string
  narrative_stage?: string
  reference_time?: number | null
  summary?: string
  digest?: string
  beat_hits?: CanonBeatHitDto[]
  tension_curve?: number[]
  arc_closure?: CanonArcClosureDto[]
  hook_type?: string | null
  conflict_caliber?: CanonConflictCaliberDto | null
  craft_meta?: Record<string, unknown> | null
  narrative_mode?: CanonNarrativeModeDto
  archived?: boolean
  embedding_model?: string | null
  embedding_version?: string | null
}

/** `canon_supersede_edges` 的覆盖请求载荷（对齐 Rust `SupersedeRequest`）。 */
export interface CanonSupersedeRequestDto {
  old_edge_ids: string[]
  cap_chapter: number
  new_edges: CanonEdgeDto[]
  caused_by?: string | null
}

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
