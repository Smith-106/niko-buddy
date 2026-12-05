/**
 * Pure Canon knowledge graph IPC / Wire DTO contracts shared across `commands/`
 * and `lib/novel/`. Zero runtime exports and zero upward imports.
 */

/** 弧光阶段枚举（U-04 提案，7 值弧光情节点语义）。 */
export type ArcStage =
  | "ghost_exposed"
  | "refusal"
  | "commitment"
  | "active"
  | "crisis"
  | "climax"
  | "resolution"

/** 边类别（与 Rust `EdgeKind` snake_case 序列化一致）。 */
export type CanonEdgeKind =
  | "world_fact"
  | "motivation"
  | "arc"
  | "foreshadow"
  | "hook"
  | "attribute"

/** 事实认知模态（与 edgeKind 正交）：assertive / belief / hypothesis / retconned。 */
export type CanonModality = "assertive" | "belief" | "hypothesis" | "retconned"

/** 场景冲突口径 DTO（对齐 Rust `ConflictCaliber` snake_case 序列化）。 */
export type CanonConflictCaliberDto = "edgerton" | "gerke" | "snyder_long"

/** 叙事模式 DTO（对齐 Rust `NarrativeMode` snake_case 序列化）。 */
export type CanonNarrativeModeDto = "snyder_commercial" | "longform_padding"

/** 弧闭环状态 DTO（对齐 Rust `ClosureState` snake_case 序列化）。 */
export type CanonClosureStateDto = "open" | "closed"

/** Episode beat 命中子结构 DTO（对齐 Rust `BeatHit`）。 */
export type CanonBeatHitDto = {
  beat_type: string
  intensity: number
  position_ratio: number
  arc_id: string
  closure_state: CanonClosureStateDto
}

/** Episode 弧闭环快照子结构 DTO（对齐 Rust `ArcClosure`）。 */
export type CanonArcClosureDto = {
  arc_id: string
  state: CanonClosureStateDto
}

/** 章节段落级原文偏移溯源 Wire DTO（对齐 Rust `CanonEvidenceSpan`，serde snake_case）。 */
export type RawCanonEvidenceSpan = {
  chapter_number: number
  paragraph_index: number
  char_start: number
  char_end: number
  quote?: string | null
}

/** 写入 `canon_entities` 的实体 DTO（对齐 Rust `CanonEntity` v5）。 */
export type CanonEntityUpsertDto = {
  id: string
  /** 实体类型（character / location / faction / item / ...），对应 Rust `#[serde(rename = "type")]`。 */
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
  arc_stage?: ArcStage | null
  arc_fundamentals?: Record<string, unknown> | null
  significant_details?: string[]
  visible_actions?: unknown[]
  craft_meta?: Record<string, unknown> | null
  archived?: boolean
  embedding_model?: string | null
  embedding_version?: string | null
  embedding?: number[] | null
}

/** `canon_query` / `canon_query_batch` 过滤条件 DTO（对齐 Rust `CanonEdgeFilter`）。 */
export type CanonEdgeFilter = {
  known_by?: string | null
  valid_at_chapter?: number | null
  include_invalidated?: boolean | null
  max_recorded_revision?: number | null
  edge_kinds?: CanonEdgeKind[] | null
  modalities?: CanonModality[] | null
  predicates?: string[] | null
  entity_ids?: string[] | null
  archived?: boolean | null
  limit?: number | null
  offset?: number | null
  digest?: string[] | null
  include_txn_retracted?: boolean | null
  as_of_txn_time?: number | null
}

/** 原始边 Wire DTO（对齐 Rust `CanonEdge`，serde snake_case；含内部句柄 `known_by`/`digest`）。 */
export type RawCanonEdge = {
  id: string
  source_id: string
  target_id: string
  predicate: string
  edge_kind: CanonEdgeKind
  valid_at?: number | null
  invalid_at?: number | null
  reference_time?: number | null
  known_by?: string[] | null
  revealed_at?: number | null
  confidence?: number | null
  source_chapter?: number | null
  digest?: string | null
  beat_label?: string | null
  modality?: CanonModality | null
  beat_hit?: boolean | null
  foreshadow_planted_at?: number | null
  hook_type?: string | null
  payoff_chapter?: number | null
  archived?: boolean | null
  recorded_revision?: number | null
  created_at?: number | null
  expired_at?: number | null
  evidence_span?: RawCanonEvidenceSpan | null
}

/** 写入 `canon_supersede_edges` 的严格边 DTO（对齐 Rust `CanonEdge` serde 契约）。 */
export type CanonWriteEdgeDto = {
  id: string
  source_id: string
  target_id: string
  predicate: string
  edge_kind: CanonEdgeKind
  valid_at?: number | null
  invalid_at?: number | null
  reference_time?: number | null
  known_by?: string[]
  revealed_at?: number | null
  confidence?: number | null
  source_chapter?: number | null
  digest?: string
  beat_label?: string | null
  modality?: CanonModality
  beat_hit?: boolean | null
  foreshadow_planted_at?: number | null
  hook_type?: string | null
  payoff_chapter?: number | null
  archived?: boolean
  recorded_revision?: number | null
  created_at?: number | null
  expired_at?: number | null
  evidence_span?: RawCanonEvidenceSpan | null
}

/** `canon_query` 与 `canon_get_revision` 的 IPC 返回载荷。 */
export type CanonQueryResponse = {
  edges: RawCanonEdge[]
  total?: number
  max_revision: number
}

/** `canon_facts_known_by` 分页原始响应。 */
export type CanonFactsKnownByResponse = {
  edges: RawCanonEdge[]
  total: number
  max_revision: number
}

/** `canon_query_batch` 原始响应（多查询单 invoke）。 */
export type CanonQueryBatchResponse = {
  results: RawCanonEdge[][]
  totals?: number[]
  max_revision: number
}

/** `canon_upsert_entities` 的 IPC 返回载荷。 */
export type CanonUpsertEntitiesResponse = {
  upserted: number
  max_revision: number
}

/** `canon_ingest_episode` 的 IPC 返回载荷。 */
export type CanonWriteResponse = {
  inserted: boolean
  max_revision: number
}

/** `canon_supersede_edges` 中的核心结果结构（对齐 Rust `SupersedeResult`）。 */
export type CanonSupersedeResultDto = {
  capped: number
  inserted: number
  missing?: string[]
  duplicate_skipped?: number
  conflict_notes?: string[]
}

/** `canon_supersede_edges` 的 IPC 返回载荷。 */
export type CanonSupersedeResponse = {
  result: CanonSupersedeResultDto
  max_revision: number
}

/** `canon_ingest_episode` 的事件请求载荷（对齐 Rust `CanonEpisode`）。 */
export type CanonEpisodeDto = {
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
  evidence_span?: RawCanonEvidenceSpan | null
}

/** `canon_supersede_edges` 的严格写请求 DTO。 */
export type CanonWriteSupersedeRequestDto = {
  old_edge_ids: string[]
  cap_chapter: number
  new_edges: CanonWriteEdgeDto[]
  caused_by?: string | null
}

/** `canon_supersede_edges` 的覆盖请求载荷。 */
export type CanonSupersedeRequestDto = {
  old_edge_ids: string[]
  cap_chapter: number
  new_edges: RawCanonEdge[]
  caused_by?: string | null
}
