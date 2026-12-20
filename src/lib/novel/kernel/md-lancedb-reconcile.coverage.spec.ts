// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import {
  consolidateTemporalObservations,
  createSequentialEdgeIdMap,
  reconcileMdLanceDb,
  resolveSequentialEdgeIds,
} from "./md-lancedb-reconcile"

describe("md-lancedb-reconcile (Wave 30 branch coverage)", () => {
  it("reconcileMdLanceDb 跳过空白磁盘路径与空白索引路径并按字典序双向排序", () => {
    const res = reconcileMdLanceDb(
      [
        { path: "   ", contentHash: "ignored" },
        { path: "wiki/z.md", contentHash: "hz" },
        { path: "wiki\\a.md", contentHash: "ha" },
        { path: "wiki/m.md", contentHash: "hm", deleted: true },
      ],
      [
        { rowId: "r-blank", path: "  \t ", contentHash: "ignored" },
        { rowId: "r-z", path: "wiki/z.md", contentHash: "hz" },
        { rowId: "r-m", path: "wiki/m.md", contentHash: "hm" },
        { rowId: "r-b", path: "wiki/b.md", contentHash: "hb" },
      ],
      { deletedPaths: ["wiki/already-gone-not-in-index.md"] },
    )

    expect(res.entries.map((e) => e.path)).toEqual([
      "wiki/a.md",
      "wiki/b.md",
      "wiki/m.md",
      "wiki/z.md",
    ])
    expect(res.counts.in_sync).toBe(1)
    expect(res.counts.missing_in_index).toBe(1)
    expect(res.counts.orphan_row).toBe(1)
    expect(res.counts.orphan_deleted_file).toBe(1)
    expect(res.inSync).toBe(false)
  })

  it("createSequentialEdgeIdMap 覆盖字符串与对象混合输入、超大不安全整数拒绝与 toPromptItems 未知 id 跳过", () => {
    const map = createSequentialEdgeIdMap([
      "edge-str-1",
      { id: " edge-obj-2 " },
      "   ",
      { id: "edge-str-1" },
    ])
    expect(map.size).toBe(2)
    expect(map.resolveIndex("0")).toBe("edge-str-1")
    expect(map.resolveIndex("#1")).toBe("edge-obj-2")
    // 超过 MAX_SAFE_INTEGER 的纯数字字符串 -> Number.isSafeInteger 为 false -> null
    expect(map.resolveIndex("999999999999999999999999")).toBeNull()

    const resolved = resolveSequentialEdgeIds(map, [0, "999999999999999999999999", 0, 1])
    expect(resolved.resolvedIds).toEqual(["edge-str-1", "edge-obj-2"])
    expect(resolved.invalidTokens).toEqual(["999999999999999999999999"])
    expect(resolved.hasHallucinations).toBe(true)

    const promptItems = map.toPromptItems([
      { id: "not-in-map", note: "skip" },
      { id: "edge-obj-2", note: "keep" },
    ])
    expect(promptItems).toEqual([{ note: "keep", idx: 1 }])
  })

  it("consolidateTemporalObservations 覆盖缺省 id/validFrom/source/confidence、全空与部分空三元组、firstValidFrom 回退、全维度排序与无 tail 语句", () => {
    const res = consolidateTemporalObservations(
      [
        // 全空三元组跳过
        { subject: "  ", predicate: "", object: " " },
        // 仅 predicate 非空 / 仅 object 非空（覆盖 L435 短路分支）
        { subject: "", predicate: "下雨", object: "" },
        { subject: "", predicate: "", object: "青石镇" },
        // 仅 subject 非空且重复 2 次 -> tail 为空串 (L493)，无 id/validFrom/source/confidence (L426/L438/L439/L489)
        { id: "   ", subject: "林澈", predicate: "", object: "" },
        { subject: "林澈", predicate: "", object: "", validFrom: Number.NaN },
        // 同 proofCount=2，不同 subject / 同 subject 不同 predicate / 同 subject+predicate 不同 object（覆盖排序 < 与 > 全分支）
        { subject: "甲", predicate: "持有", object: "铁剑", validFrom: 8 },
        { subject: "甲", predicate: "持有", object: "铁剑", validFrom: 2 },
        { subject: "甲", predicate: "持有", object: "木杖", validFrom: 1 },
        { subject: "甲", predicate: "持有", object: "木杖", validFrom: 3 },
        { subject: "甲", predicate: "持有", object: "铜匕", validFrom: 1 },
        { subject: "甲", predicate: "持有", object: "铜匕", validFrom: 2 },
        { subject: "甲", predicate: "位于", object: "雾港", validFrom: 1 },
        { subject: "甲", predicate: "位于", object: "雾港", validFrom: 2 },
        { subject: "乙", predicate: "位于", object: "北城", validFrom: 1 },
        { subject: "乙", predicate: "位于", object: "北城", validFrom: 2 },
      ],
      { minProofCount: 2 },
    )

    const subjectOnly = res.observations.find((o) => o.subject === "林澈")
    expect(subjectOnly).toBeDefined()
    expect(subjectOnly?.statement).toBe("林澈（证据×2）")
    expect(subjectOnly?.evidenceIds).toEqual([])
    expect(subjectOnly?.sources).toEqual([])
    expect(subjectOnly?.firstValidFrom).toBe(0)
    expect(subjectOnly?.confidence).toBe(0.8) // 0.75 + 0.05

    const ironSword = res.observations.find((o) => o.object === "铁剑")
    expect(ironSword?.firstValidFrom).toBe(2)
    expect(ironSword?.latestValidFrom).toBe(8)

    const keys = res.observations.map((o) => `${o.subject}|${o.predicate}|${o.object}`)
    expect(keys).toEqual([
      "乙|位于|北城",
      "林澈||",
      "甲|位于|雾港",
      "甲|持有|木杖",
      "甲|持有|铁剑",
      "甲|持有|铜匕",
    ])
  })
})
