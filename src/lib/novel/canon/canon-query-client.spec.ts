// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { CanonEdgeFilter, CanonQueryBatchResponse } from "./canon-wire-types"

const canonMocks = vi.hoisted(() => ({
  canonQueryBatch: vi.fn<
    (projectId: string, filters: CanonEdgeFilter[]) => Promise<CanonQueryBatchResponse>
  >(),
}))

vi.mock("@/commands/canon", () => ({
  canonQueryBatch: canonMocks.canonQueryBatch,
}))

import { queryCanonBatch } from "./index"

describe("canon-query-client (REV2-059)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("queryCanonBatch 透传参数到 commands/canon.canonQueryBatch 并返回结果", async () => {
    const expected: CanonQueryBatchResponse = { results: [[]], max_revision: 7 }
    canonMocks.canonQueryBatch.mockResolvedValueOnce(expected)
    const filters: CanonEdgeFilter[] = [{ edge_kinds: ["motivation", "arc"] }]

    const actual = await queryCanonBatch("/book", filters)

    expect(actual).toBe(expected)
    expect(canonMocks.canonQueryBatch).toHaveBeenCalledTimes(1)
    expect(canonMocks.canonQueryBatch).toHaveBeenCalledWith("/book", filters)
  })

  it("#127.7: queryCanonBatch 出口经 assertNoHandleLeak 拦截 known_by/digest 句柄外泄", async () => {
    const leaked = {
      results: [[{ id: "e1", source_id: "a", target_id: "b", predicate: "knows", known_by: ["secret"] }]],
      max_revision: 8,
    } as unknown as CanonQueryBatchResponse
    canonMocks.canonQueryBatch.mockResolvedValueOnce(leaked)
    await expect(queryCanonBatch("/book", [])).rejects.toThrow("禁句柄外泄断言失败")
  })
})
