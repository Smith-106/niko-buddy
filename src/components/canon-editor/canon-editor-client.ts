// Canon IPC 适配层（T18a / F-01）。
//
// 当前直连 `canon_query_batch`（T13，src-tauri/src/canon_commands.rs）。
// T14 落地 `canon-graph-client` 后，可把本文件实现替换为该 client 的调用，
// 组件层（canon-editor.tsx）无需改动——本文件即是唯一的 IPC 缝合点。
//
// 嵌套 filter 字段保持 snake_case（与 Rust serde 结构体字段一致），
// 仅顶层 invoke 参数名使用 camelCase（Tauri 自动转换为 Rust 的 project_id）。

import type { CanonEdgeFilter, EdgeKind } from "./canon-types"
import { buildCanonEdgeFilter, queryCanonBatch } from "@/lib/novel/canon"

/**
 * 向后兼容重导出：只读批量查询客户端已下沉至 `@/lib/novel/canon`（REV2-059）。
 */
export { queryCanonBatch }


/**
 * 将当前过滤输入构建为单个 CanonEdgeFilter。
 * v2.8 P1-2：委托共享构造器 buildCanonEdgeFilter（42-spec §17 P1-2 骨架接线），
 * 产物为全 null 字段对象（未提供的维不过滤）。分页 offset/limit 不在此处搭载，
 * 仅在 reload 调用点注入（避免 page → filter → 重置 page 死循环）。
 */
export function buildFilter(input: {
  knownBy: string
  validAtChapter: string
  edgeKind: EdgeKind | "all"
}): CanonEdgeFilter {
  const chapter = Number.parseInt(input.validAtChapter, 10)
  return buildCanonEdgeFilter({
    knownBy: input.knownBy.trim() || undefined,
    validAtChapter: Number.isFinite(chapter) ? chapter : undefined,
    edgeKinds: input.edgeKind === "all" ? undefined : [input.edgeKind],
  })
}

/** 解析 revealed_at 输入框文本：空白 → null（未登记）；非法整数 → NaN。 */
export function parseChapterInput(text: string): number | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  return Number.parseInt(trimmed, 10)
}
