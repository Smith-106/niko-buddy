// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { describe, expect, it } from "vitest"
import {
  assignParallelEdgeLanes,
  IncrementalNodeBBoxCache,
  type NodeBBoxEntry,
} from "./canvas-layout-utils"

function makeNodes(count: number): NodeBBoxEntry[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `n-${idx}`,
    x: idx * 20,
    y: (idx % 10) * 15,
    width: 100,
    height: 50,
  }))
}

describe("canvas-layout-utils (W2-5)", () => {
  it("assigns centered non-overlapping lanes for parallel and reverse-direction edges", () => {
    const lanes = assignParallelEdgeLanes([
      { id: "single", source: "a", target: "b" },
      { id: "p1", source: "x", target: "y" },
      { id: "p2", source: "y", target: "x" },
      { id: "t1", source: "m", target: "n" },
      { id: "t2", source: "n", target: "m" },
      { id: "t3", source: "m", target: "n" },
    ])

    expect(lanes.get("single")).toEqual({ laneIndex: 0, laneCount: 1, offsetPx: 0, labelOffsetY: 0 })
    const p1 = lanes.get("p1")!
    const p2 = lanes.get("p2")!
    expect(p1.laneCount).toBe(2)
    expect(p1.offsetPx).toBe(-12)
    expect(p2.offsetPx).toBe(12)
    expect(p1.labelOffsetY).toBe(-9)
    expect(p2.labelOffsetY).toBe(9)

    const t1 = lanes.get("t1")!
    const t2 = lanes.get("t2")!
    const t3 = lanes.get("t3")!
    expect([t1.offsetPx, t2.offsetPx, t3.offsetPx]).toEqual([-24, 0, 24])

    // 非法间距回退默认 24
    const fallback = assignParallelEdgeLanes(
      [
        { id: "e1", source: "a", target: "b" },
        { id: "e2", source: "a", target: "b" },
      ],
      -10,
    )
    expect(fallback.get("e1")?.offsetPx).toBe(-12)
  })

  it("uses full recompute below 80 nodes and incremental dirty updates at >= 80 nodes", () => {
    const cache = new IncrementalNodeBBoxCache()
    expect(cache.syncNodes([], "ctx:1")).toBeNull()
    expect(cache.updateDirtyNodes([])).toBeNull()

    // 小图（<80）走全量重算
    const small = makeNodes(10)
    const smallBox = cache.syncNodes(small, "ctx:small")
    expect(smallBox).toEqual({ minX: 0, minY: 0, maxX: 280, maxY: 185, width: 280, height: 185 })
    cache.updateDirtyNodes([{ id: "n-0", x: -10, y: 0, width: -5, height: Number.NaN }])
    expect(cache.getStats().incrementalUpdateCount).toBe(0)

    // 大图（>=80）：首次全量，后续内部脏节点移动或向外扩展走增量
    const large = makeNodes(80)
    const box1 = cache.syncNodes(large, "ctx:large")
    expect(box1).toBeTruthy()
    const statsAfterInit = cache.getStats()

    // 无变更同步零重算
    expect(cache.syncNodes(large, "ctx:large")).toEqual(box1)
    expect(cache.getStats().fullRecomputeCount).toBe(statsAfterInit.fullRecomputeCount)

    // 单个内部节点（非边界节点 idx=45）向左上/右下扩展均触发增量更新（不增加 fullRecomputeCount）
    const expanded = large.map((n, idx) => (idx === 45 ? { ...n, x: 5000, y: 3000 } : n))
    const box2 = cache.syncNodes(expanded, "ctx:large")
    expect(box2?.maxX).toBe(5100)
    expect(box2?.maxY).toBe(3050)
    expect(cache.getStats().fullRecomputeCount).toBe(statsAfterInit.fullRecomputeCount)
    expect(cache.getStats().incrementalUpdateCount).toBe(1)

    const expandedMin = cache.updateDirtyNodes([{ id: "n-46", x: -500, y: -300, width: 100, height: 50 }])
    expect(expandedMin?.minX).toBe(-500)
    expect(expandedMin?.minY).toBe(-300)
    expect(cache.getStats().incrementalUpdateCount).toBe(2)

    // 四条边界向内收缩均触发紧致全量回退
    const shrunkMax = cache.updateDirtyNodes([{ id: "n-45", x: 100, y: 100, width: 100, height: 50 }])
    expect(shrunkMax?.maxX).toBeLessThan(5100)
    expect(cache.getStats().fullRecomputeCount).toBe(statsAfterInit.fullRecomputeCount + 1)

    const shrunkMin = cache.updateDirtyNodes([{ id: "n-46", x: 100, y: 100, width: 100, height: 50 }])
    expect(shrunkMin?.minX).toBeGreaterThan(-500)
    expect(cache.getStats().fullRecomputeCount).toBe(statsAfterInit.fullRecomputeCount + 2)

    // 单独 Y 边界收缩（minY 与 maxY）
    cache.updateDirtyNodes([{ id: "n-47", x: 100, y: -900, width: 100, height: 50 }])
    cache.updateDirtyNodes([{ id: "n-47", x: 100, y: 50, width: 100, height: 50 }])
    cache.updateDirtyNodes([{ id: "n-48", x: 100, y: 4000, width: 100, height: 50 }])
    cache.updateDirtyNodes([{ id: "n-48", x: 100, y: 50, width: 100, height: 50 }])
    expect(cache.getStats().fullRecomputeCount).toBe(statsAfterInit.fullRecomputeCount + 4)

    // 节点数变化或 ID 变更或 contextKey 变更触发全量失效
    cache.syncNodes([...large, { id: "extra", x: 0, y: 0, width: 10, height: 10 }], "ctx:large")
    const renamed = large.map((n, idx) => (idx === 0 ? { ...n, id: "brand-new" } : n))
    cache.syncNodes(large, "ctx:large")
    cache.syncNodes(renamed, "ctx:large")
    cache.syncNodes(renamed, "ctx:other-theme")
    cache.invalidate()
    expect(cache.getStats().nodeCount).toBe(0)
  })
})
