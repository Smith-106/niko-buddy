import { describe, expect, it } from "vitest"
import {
  consolidateTemporalObservations,
  createSequentialEdgeIdMap,
  reconcileMdLanceDb,
  resolveSequentialEdgeIds,
} from "./md-lancedb-reconcile"

describe("md-lancedb-reconcile (MOD-10-ts)", () => {
  it("reconcileMdLanceDb 五态纯函数对账完整识别并输出零残留清理/重建动作集", () => {
    const result = reconcileMdLanceDb(
      [
        { path: "wiki/entities/lin-che.md", contentHash: "hash-sync" },
        { path: "wiki/entities/new-char.md", contentHash: "hash-new" },
        { path: "wiki/entities/edited-char.md", contentHash: "hash-v2" },
        { path: "wiki/entities/tombstoned.md", contentHash: "hash-dead", deleted: true },
      ],
      [
        { rowId: "row-sync-1", path: "wiki\\entities\\lin-che.md", contentHash: "hash-sync" },
        { rowId: "row-stale-1", path: "wiki/entities/edited-char.md", contentHash: "hash-v1" },
        { rowId: "row-stale-2", path: "wiki/entities/edited-char.md", contentHash: "hash-v1" },
        { rowId: "row-orphan-1", path: "wiki/entities/renamed-old.md", contentHash: "hash-old" },
        { rowId: "row-del-1", path: "wiki/entities/tombstoned.md", contentHash: "hash-dead" },
      ],
    )

    expect(result.inSync).toBe(false)
    expect(result.counts).toEqual({
      in_sync: 1,
      missing_in_index: 1,
      stale_hash: 1,
      orphan_row: 1,
      orphan_deleted_file: 1,
    })

    expect(result.actions.keepPaths).toEqual(["wiki/entities/lin-che.md"])
    expect(result.actions.upsertPaths).toEqual(["wiki/entities/new-char.md"])
    expect(result.actions.rebuildPaths).toEqual(["wiki/entities/edited-char.md"])
    expect(result.actions.deletePaths).toEqual([
      "wiki/entities/renamed-old.md",
      "wiki/entities/tombstoned.md",
    ])
    expect(result.actions.deleteRowIds).toEqual([
      "row-stale-1",
      "row-stale-2",
      "row-orphan-1",
      "row-del-1",
    ])
  })

  it("外部重命名 Markdown 文件后可零残留清理旧路径全部索引行并重建新路径", () => {
    const res = reconcileMdLanceDb(
      [{ path: "wiki/entities/shen-yuan-renamed.md", contentHash: "h-same" }],
      [
        { rowId: "chunk-a", path: "wiki/entities/shen-yuan.md", contentHash: "h-same" },
        { rowId: "chunk-b", path: "wiki/entities/shen-yuan.md", contentHash: "h-same" },
      ],
    )
    expect(res.counts.orphan_row).toBe(1)
    expect(res.counts.missing_in_index).toBe(1)
    expect(res.actions.deleteRowIds).toEqual(["chunk-a", "chunk-b"])
    expect(res.actions.upsertPaths).toEqual(["wiki/entities/shen-yuan-renamed.md"])

    // 全同步态
    const synced = reconcileMdLanceDb(
      [{ path: "wiki/entities/shen-yuan-renamed.md", contentHash: "h-same" }],
      [{ rowId: "chunk-new", path: "wiki/entities/shen-yuan-renamed.md", contentHash: "h-same" }],
    )
    expect(synced.inSync).toBe(true)
  })

  it("createSequentialEdgeIdMap / resolveSequentialEdgeIds 实现 0..N 整数防幻觉双向映射", () => {
    const edges = [
      { id: "canon-uuid-9f1a-0001", subject: "林澈", object: "轩辕剑" },
      { id: "canon-uuid-4c2b-0002", subject: "沈鸢", object: "青云观" },
      { id: "canon-uuid-9f1a-0001", subject: "林澈", object: "轩辕剑" }, // 重复 id 去重
    ]
    const idMap = createSequentialEdgeIdMap(edges)
    expect(idMap.size).toBe(2)

    const promptItems = idMap.toPromptItems(edges.slice(0, 2))
    expect(promptItems).toEqual([
      { idx: 0, subject: "林澈", object: "轩辕剑" },
      { idx: 1, subject: "沈鸢", object: "青云观" },
    ])
    expect("id" in promptItems[0]!).toBe(false)

    const resolved = resolveSequentialEdgeIds(idMap, [0, "1", "#1", 99, -1, 1.5, "canon-uuid-fake"])
    expect(resolved.resolvedIds).toEqual([
      "canon-uuid-9f1a-0001",
      "canon-uuid-4c2b-0002",
    ])
    expect(resolved.hasHallucinations).toBe(true)
    expect(resolved.invalidTokens).toEqual([99, -1, 1.5, "canon-uuid-fake"])
  })

  it("consolidateTemporalObservations 从高频重复事实归并稳健观测并记录 proof_count", () => {
    const result = consolidateTemporalObservations(
      [
        { id: "f1", subject: "小白", predicate: "持有", object: "轩辕剑", validFrom: 1, confidence: 0.8, source: "ch1" },
        { id: "f2", subject: "白砚", predicate: "持有", object: "轩辕剑", validFrom: 3, confidence: 0.9, source: "ch3" },
        { id: "f3", subject: "白砚", predicate: "持有", object: "轩辕剑", validFrom: 5, confidence: 0.85, source: "ch5" },
        { id: "f3", subject: "白砚", predicate: "持有", object: "轩辕剑", validFrom: 5, confidence: 0.85, source: "ch5" }, // 同 id 去重
        { id: "f4", subject: "白砚", predicate: "位于", object: "青云山", validFrom: 2, source: "ch2" }, // 单次噪声
        { id: "f5", subject: "白砚", predicate: "位于", object: "青云山", validFrom: 4, expired_at: 1700000000, source: "ch4" }, // 已现实撤回
      ],
      {
        aliasMap: { canonical: "白砚", aliases: ["小白"] },
      },
    )

    expect(result.droppedExpiredCount).toBe(1)
    expect(result.observations).toHaveLength(1)
    expect(result.observations[0]).toMatchObject({
      subject: "白砚",
      predicate: "持有",
      object: "轩辕剑",
      proof_count: 3,
      evidenceIds: ["f1", "f2", "f3"],
      sources: ["ch1", "ch3", "ch5"],
      firstValidFrom: 1,
      latestValidFrom: 5,
    })
    expect(result.observations[0]!.statement).toContain("证据×3")
  })
})
