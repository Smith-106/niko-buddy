// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * Canon 领域只读批量查询客户端（REV2-059 / CWE-1061 下沉自 UI 组件层）。
 *
 * 封装 `@/commands/canon` 的 `canonQueryBatch`（对应 Rust `canon_query_batch`），
 * 供审校中心、Canon 编辑器等上层视图统一通过 `@/lib/novel/canon` 领域窄入口消费。
 */

import { canonQueryBatch } from "@/commands/canon"
import type { CanonEdgeFilter, CanonQueryBatchResponse } from "../canon-wire-types"

/**
 * 调用 `canon_query_batch`：一批 filter → 一批结果 + `totals` + `max_revision`。
 */
export async function queryCanonBatch(
  projectId: string,
  filters: CanonEdgeFilter[],
): Promise<CanonQueryBatchResponse> {
  return canonQueryBatch(projectId, filters)
}
