// Canon 只读视图类型（T18a / F-01）。
//
// 这些类型镜像 `src-tauri/src/types/canon_types.rs` 与
// `src-tauri/src/canon_commands.rs` 的 serde 序列化形态：
//   - 顶层 invoke 参数名走 Tauri 的 camelCase↔snake_case 转换（projectId）；
//   - 嵌套结构体字段保持 Rust serde 的 snake_case（known_by / valid_at_chapter /
//     edge_kinds / max_revision / results / edges ...），与 vectorstore 命令一致。
//
// 本文件为纯类型契约，不含运行时逻辑，便于在 vitest 中直接断言。

import type { CanonEdgeFilter, CanonEdgeKind, CanonQueryBatchResponse, RawCanonEdge } from "@/lib/novel/canon"

export type { CanonEdgeFilter, CanonQueryBatchResponse }

/** §3 edges.edge_kind 开放/受限注册表（同源复用 `@/lib/novel` `CanonEdgeKind`）。 */
export type EdgeKind = CanonEdgeKind

/** EdgeKind 本地化键映射（只读视图展示用）。 */
export const EDGE_KIND_LABELS: Record<EdgeKind, string> = {
  world_fact: "canon.edgeKinds.worldFact",
  motivation: "canon.edgeKinds.motivation",
  arc: "canon.edgeKinds.arc",
  foreshadow: "canon.edgeKinds.foreshadow",
  hook: "canon.edgeKinds.hook",
  attribute: "canon.edgeKinds.attribute",
}

/** canon_edges 行（同源复用 `@/lib/novel` `RawCanonEdge`）。 */
export type CanonEdge = RawCanonEdge

// ── G3 bi-temporal 事务时间轴查询辅助 (51 号报告，镜像 Rust CanonEdge::effective_*) ──

/**
 * 事务有效版本判定：记录在 `atTime`（unix seconds）是否为当前有效版本。
 * created_at <= atTime < expired_at（null/undefined 边界视为开放）。
 * 语义：查「某系统时刻该事实的当前版本」（bi-temporal as-of 查询）。
 */
export function isCanonEdgeEffectiveAt(edge: CanonEdge, atTime: number): boolean {
  const afterStart = edge.created_at == null || edge.created_at <= atTime
  const beforeEnd = edge.expired_at == null || atTime < edge.expired_at
  return afterStart && beforeEnd
}

/**
 * 有效事务开始时间（回退：created_at 缺失 → valid_at → 0）。
 * 旧数据无事务时间轴时用故事时间近似回退（守向后兼容，镜像 Rust effective_created_at）。
 */
export function effectiveCanonCreatedAt(edge: CanonEdge): number {
  return edge.created_at ?? edge.valid_at ?? 0
}

/**
 * 有效事务结束时间（回退：expired_at 缺失 → invalid_at → Number.MAX_SAFE_INTEGER 表示仍有效）。
 */
export function effectiveCanonExpiredAt(edge: CanonEdge): number {
  return edge.expired_at ?? edge.invalid_at ?? Number.MAX_SAFE_INTEGER
}
