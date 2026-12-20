// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import type { CanonDualWriteOp, CanonWriteOutcome } from "./canon-dual-write"
import type { RawCanonEdge } from "./canon-graph-client"
import type { ChapterSnapshot } from "../chapter/chapter-ingest"
import {
  applySupersedeOutcomesToActiveEdges,
  collectSnapshotCandidateKeys,
} from "./canon-backfill-ops"

describe("canon-backfill-ops (Wave 30 branch coverage)", () => {
  it("collectSnapshotCandidateKeys 覆盖 newCanonFacts 缺省回退空数组", () => {
    const snap = {
      chapterId: "chapter-1",
      chapterNumber: 1,
      newCanonFacts: undefined,
      beliefFacts: [{ subject: "林澈", predicate: "怀疑", object: "长老", holder: "林澈", chapterNumber: 1 }],
      hypothesisFacts: [{ subject: "暗门", predicate: "通向", object: "密室", holder: "林澈", confidence: 0.6, chapterNumber: 1 }],
    } as unknown as ChapterSnapshot

    const keys = collectSnapshotCandidateKeys(snap)
    expect(keys).toEqual([
      { source_id: "林澈", predicate: "怀疑" },
      { source_id: "暗门", predicate: "通向" },
    ])
  })

  it("applySupersedeOutcomesToActiveEdges 覆盖 old_edge_ids/new_edges 缺省、畸形边跳过与全部默认字段回退", () => {
    const active = new Map<string, RawCanonEdge>()
    const invalidated = new Set<string>(["e-min", "e-op-dig"])

    const okOutcome: CanonWriteOutcome = {
      digest: "d",
      legacy: { ok: true },
      canon: { ok: true },
    } as unknown as CanonWriteOutcome

    const ops: CanonDualWriteOp[] = [
      // 1) old_edge_ids 与 new_edges 均缺失 -> 走 ?? []
      {
        digest: "d-empty",
        content: {},
        legacyPayload: {},
        canonPayload: {
          kind: "supersede",
          request: {} as unknown as Extract<CanonDualWriteOp["canonPayload"], { kind: "supersede" }>["request"],
        },
      },
      // 2) 含畸形边（缺 id / 非字符串字段）+ 仅含必填字段的最小边，且 op.digest 为 undefined -> digest 回退 null
      {
        digest: undefined as unknown as string,
        content: {},
        legacyPayload: {},
        canonPayload: {
          kind: "supersede",
          request: {
            old_edge_ids: ["removed-1"],
            cap_chapter: 7,
            caused_by: "test",
            new_edges: [
              { id: "", source_id: "a", target_id: "b", predicate: "p" },
              { id: "bad-src", source_id: 123, target_id: "b", predicate: "p" },
              { id: "e-min", source_id: "林澈", target_id: "雾港", predicate: "位于" },
            ],
          } as unknown as Extract<CanonDualWriteOp["canonPayload"], { kind: "supersede" }>["request"],
        },
      },
      // 3) ne.digest 缺失但 op.digest 存在 -> digest 回退 op.digest
      {
        digest: "op-fallback-digest",
        content: {},
        legacyPayload: {},
        canonPayload: {
          kind: "supersede",
          request: {
            old_edge_ids: [],
            cap_chapter: 7,
            caused_by: "test",
            new_edges: [
              { id: "e-op-dig", source_id: "苏璃", target_id: "长剑", predicate: "持有" },
            ],
          } as unknown as Extract<CanonDualWriteOp["canonPayload"], { kind: "supersede" }>["request"],
        },
      },
    ]

    applySupersedeOutcomesToActiveEdges(ops, [okOutcome, okOutcome, okOutcome], 7, active, invalidated)

    expect(invalidated.has("removed-1")).toBe(true)
    expect(invalidated.has("e-min")).toBe(false)
    expect(active.has("bad-src")).toBe(false)
    expect(active.get("e-min")).toEqual({
      id: "e-min",
      source_id: "林澈",
      target_id: "雾港",
      predicate: "位于",
      edge_kind: "world_fact",
      valid_at: 7,
      invalid_at: null,
      source_chapter: 7,
      revealed_at: 7,
      known_by: [],
      modality: "assertive",
      digest: null,
      archived: false,
    })
    expect(active.get("e-op-dig")?.digest).toBe("op-fallback-digest")
  })
})
