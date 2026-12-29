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
import { assertNoHandleLeak } from "./canon-graph-client"
import type { CanonEdgeFilter, CanonQueryBatchResponse } from "./canon-wire-types"

/**
 * 调用 `canon_query_batch`：一批 filter → 一批结果 + `totals` + `max_revision`。
 * 出口统一经 `assertNoHandleLeak` 校验，阻断 `known_by`/`digest` 内部句柄外泄（#127.7）。
 */
export async function queryCanonBatch(
  projectId: string,
  filters: CanonEdgeFilter[],
): Promise<CanonQueryBatchResponse> {
  const response = await canonQueryBatch(projectId, filters)
  if (Array.isArray(response?.results)) {
    for (const bucket of response.results) {
      if (!Array.isArray(bucket)) continue
      for (const edge of bucket) {
        assertNoHandleLeak(edge)
      }
    }
  }
  return response
}
