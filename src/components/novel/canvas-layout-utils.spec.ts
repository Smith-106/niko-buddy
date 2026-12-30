// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { describe, expect, it } from "vitest"
import { assignParallelEdgeLanes } from "./canvas-layout-utils"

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
})
