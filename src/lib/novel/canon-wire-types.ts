/**
 * Canon 知识图谱 IPC / Wire DTO 单一真源（STD-W25-03）。
 *
 * 与 Rust `src-tauri/src/canon/{types,types_query,commands_*}.rs` 的 serde snake_case
 * 序列化契约一一对应；`commands/canon.ts`、`canon-graph-client.ts`、`canon-dual-write.ts`、
 * `edit-impact-analyzer.ts` 与 `canon-editor/*` 均统一消费本模块（经 `@/lib/novel` 导出）。
 */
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
  CanonWriteEdgeDto,
  CanonWriteResponse,
  CanonWriteSupersedeRequestDto,
  RawCanonEdge,
  RawCanonEvidenceSpan,
} from "@/types/canon-wire"

export type {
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
  CanonWriteEdgeDto,
  CanonWriteResponse,
  CanonWriteSupersedeRequestDto,
  RawCanonEdge,
  RawCanonEvidenceSpan,
}

/** 边类别（与 Rust `EdgeKind` snake_case 序列化一致）。 */
export const CANON_EDGE_KINDS = [
  "world_fact",
  "motivation",
  "arc",
  "foreshadow",
  "hook",
  "attribute",
] as const satisfies readonly CanonEdgeKind[]

/** 四-4：未知 edge_kind 回退。 */
export function normalizeEdgeKind(value: unknown): CanonEdgeKind {
  for (const kind of CANON_EDGE_KINDS) if (value === kind) return kind
  return "world_fact"
}

/** 事实认知模态（落点①，与 edgeKind 正交）。 */
export const CANON_MODALITIES = [
  "assertive",
  "belief",
  "hypothesis",
  "retconned",
] as const satisfies readonly CanonModality[]

/** 四-4：未知 modality 回退为 null。 */
export function normalizeModality(value: unknown): CanonModality | null {
  for (const modality of CANON_MODALITIES) if (value === modality) return modality
  return null
}
