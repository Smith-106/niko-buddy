/**
 * Canon 知识图谱 IPC / Wire DTO 单一真源（STD-W25-03）。
 *
 * 与 Rust `src-tauri/src/canon/{types,types_query,commands_*}.rs` 的 serde snake_case
 * 序列化契约一一对应；`commands/canon.ts`、`canon-graph-client.ts`、`canon-dual-write.ts`、
 * `edit-impact-analyzer.ts` 与 `canon-editor/*` 均统一消费本模块（经 `@/lib/novel` 导出）。
 */
import type { ArcStage } from "./craft/canon-craft-fields"

export type { ArcStage }

/** 边类别（与 Rust `EdgeKind` snake_case 序列化一致）。 */
export const CANON_EDGE_KINDS = [
  "world_fact",
  "motivation",
  "arc",
  "foreshadow",
  "hook",
  "attribute",
] as const
export type CanonEdgeKind = (typeof CANON_EDGE_KINDS)[number]

/**
 * 四-4：未知 edge_kind 回退。Rust 加变体而前端未跟进时收敛为 world_fact
 * （最中性的事实边），不让未知字面量流入投影与展示。
 */
export function normalizeEdgeKind(value: unknown): CanonEdgeKind {
  for (const kind of CANON_EDGE_KINDS) if (value === kind) return kind
  return "world_fact"
}

/** 事实认知模态（落点①，与 edgeKind 正交）：assertive=叙述者断言（默认）；belief=角色相信；hypothesis=假设；retconned=回溯改写。 */
export const CANON_MODALITIES = ["assertive", "belief", "hypothesis", "retconned"] as const
export type CanonModality = (typeof CANON_MODALITIES)[number]

/** 四-4：未知 modality 回退为 null（与旧数据缺字段同语义）。 */
export function normalizeModality(value: unknown): CanonModality | null {
  for (const modality of CANON_MODALITIES) if (value === modality) return modality
  return null
}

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
  /** 召回已失效窗口边（"曾以为"）：true=保留 invalid_at<=章节 的边；缺省/ false=旧行为（仅有效边）。与 Rust `include_invalidated` 对齐。 */
  include_invalidated?: boolean | null
  /** as-of-revision 视角重建：仅返回 recorded_revision <= 该值的边（None=旧数据无戳，始终保留）。 */
  max_recorded_revision?: number | null
  edge_kinds?: CanonEdgeKind[] | null
  modalities?: CanonModality[] | null
  predicates?: string[] | null
  entity_ids?: string[] | null
  archived?: boolean | null
  limit?: number | null
  /** 分页偏移（v2.8 P1-2）：仅 paged 读路径消费；缺省 = 旧行为（全量/limit 截断）。 */
  offset?: number | null
  /** 按 digest 列表过滤（精确匹配；DEBT-20260621-30b supersede 分歧检测用）。 */
  digest?: string[] | null
  /** 是否包含现实改稿撤回边（expired_at 已到达）：true=保留撤回边；缺省/false=仅未被撤回边。 */
  include_txn_retracted?: boolean | null
  /** 现实事务时间快照（Unix 秒）；null/undefined=当前最新现实态。 */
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
  /** 内部认知轴句柄：知晓该事实的 POV 集合。读出口禁止外泄。 */
  known_by?: string[] | null
  revealed_at?: number | null
  confidence?: number | null
  source_chapter?: number | null
  /** 写路径幂等键。内部句柄，读出口禁止外泄。 */
  digest?: string | null
  beat_label?: string | null
  /** 认知模态（落点①）：assertive/belief/hypothesis/retconned。旧数据（data JSON 无此字段）→ undefined。 */
  modality?: CanonModality | null
  beat_hit?: boolean | null
  foreshadow_planted_at?: number | null
  hook_type?: string | null
  payoff_chapter?: number | null
  archived?: boolean | null
  /** 写入该边的写尝试 revision（attempt-count，含幂等 skip 的 post-bump 值）；旧数据无此字段 → undefined。 */
  recorded_revision?: number | null
  /** 创建时间戳（Unix 秒）。 */
  created_at?: number | null
  /** 封顶/supersede 时间戳（Unix 秒）；有效边为 null。 */
  expired_at?: number | null
  /** MOD-16 / SPEC-A3：章节段落级原文偏移溯源。 */
  evidence_span?: RawCanonEvidenceSpan | null
}

/**
 * 写入 `canon_supersede_edges` 的严格边 DTO（对齐 Rust `CanonEdge` serde 契约）。
 *
 * Rust `CanonEdge` 中 `known_by` / `digest` / `modality` / `archived` 均是非 `Option`
 * 的 `#[serde(default)]` 字段——可以省略（`undefined`），但绝不允许序列化为 JSON `null`。
 * 本类型是 `RawCanonEdge` 的严格子类型，仅限写路径使用；读路径继续使用 `RawCanonEdge`。
 */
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
  /** v2.8 P1-2：过滤后全量计数（分页时为幸存集全量；旧后端无此字段 → undefined）。 */
  total?: number
  max_revision: number
}

/** `canon_facts_known_by` 分页原始响应（P1-1：offset/limit/total）。 */
export type CanonFactsKnownByResponse = {
  edges: RawCanonEdge[]
  total: number
  max_revision: number
}

/** `canon_query_batch` 原始响应（多查询单 invoke）。 */
export type CanonQueryBatchResponse = {
  results: RawCanonEdge[][]
  /** v2.8 P1-2：与 results 下标一一对应的过滤后全量计数（旧后端无此字段 → undefined）。 */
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

/** `canon_supersede_edges` 的严格写请求 DTO（`new_edges` 禁用非 `Option` 字段的 `null`）。 */
export type CanonWriteSupersedeRequestDto = {
  old_edge_ids: string[]
  cap_chapter: number
  new_edges: CanonWriteEdgeDto[]
  caused_by?: string | null
}

/** `canon_supersede_edges` 的覆盖请求载荷（对齐 Rust `SupersedeRequest`；双写写路径请收窄到 `CanonWriteSupersedeRequestDto`）。 */
export type CanonSupersedeRequestDto = {
  old_edge_ids: string[]
  cap_chapter: number
  new_edges: RawCanonEdge[]
  caused_by?: string | null
}
