// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, it, expect } from "vitest"
import {
  buildCommunityBubbleShapes,
  computeConvexHull,
  isPointInPolygon,
  type Point2D,
} from "./graph-community-bubbles"

describe("graph-community-bubbles", () => {
  describe("computeConvexHull", () => {
    it("drops interior points and returns counter-clockwise hull vertices", () => {
      const pts: Point2D[] = [
        { x: 0, y: 0 },
        { x: 100, y: 0 },
        { x: 100, y: 100 },
        { x: 0, y: 100 },
        { x: 50, y: 50 },
        { x: 25, y: 75 },
      ]
      const hull = computeConvexHull(pts)
      expect(hull).toHaveLength(4)
    })

    it("returns input points unchanged when <= 2 points", () => {
      expect(computeConvexHull([{ x: 5, y: 6 }])).toEqual([{ x: 5, y: 6 }])
      expect(computeConvexHull([{ x: 0, y: 0 }, { x: 10, y: 0 }])).toHaveLength(2)
    })
  })

  describe("buildCommunityBubbleShapes", () => {
    it("builds circle (1 node), capsule (2 nodes), and closed cubic spline (3+ nodes)", () => {
      const shapes = buildCommunityBubbleShapes(
        [
          { communityId: 0, label: "独点", color: "#3b82f6", points: [{ x: 40, y: 40 }] },
          {
            communityId: 1,
            label: "双人",
            color: "#10b981",
            points: [{ x: 100, y: 100 }, { x: 180, y: 100 }],
          },
          {
            communityId: 2,
            label: "铁三角",
            color: "#f59e0b",
            points: [{ x: 300, y: 200 }, { x: 400, y: 210 }, { x: 350, y: 300 }],
          },
        ],
        { padding: 28, minNodesPerBubble: 1 },
      )
      expect(shapes).toHaveLength(3)
      expect(shapes[0].pathData).toContain("A ")
      expect(shapes[1].pathData).toContain("A ")
      // 2-node capsule must use outward sweep-flag=0 on both endcap arcs (no inward bow-tie)
      expect(shapes[1].pathData.match(/ 0 0 0 /g)).toHaveLength(2)
      expect(shapes[2].pathData).toContain("C ")
      expect(shapes[2].pathData.endsWith("Z")).toBe(true)
      expect(shapes[2].nodeCount).toBe(3)
    })

    it("filters out singleton clusters by default (minNodesPerBubble = 2)", () => {
      const shapes = buildCommunityBubbleShapes([
        { communityId: 0, label: "孤点", color: "#3b82f6", points: [{ x: 10, y: 10 }] },
      ])
      expect(shapes).toEqual([])
    })

    it("drops non-finite points and deduplicates near-identical points (L69, L71)", () => {
      const shapes = buildCommunityBubbleShapes(
        [
          {
            communityId: 7,
            label: "去重",
            color: "#6366f1",
            points: [
              { x: Number.NaN, y: 10 },
              { x: 10, y: Number.POSITIVE_INFINITY },
              { x: 50, y: 50 },
              { x: 50.1, y: 50.1 },
              { x: 120, y: 50 },
            ],
          },
        ],
        { padding: 20, minNodesPerBubble: 2 },
      )
      expect(shapes).toHaveLength(1)
      expect(shapes[0]?.nodeCount).toBe(5)
      expect(shapes[0]?.pathData.match(/ 0 0 0 /g)).toHaveLength(2)
    })
  })

  describe("isPointInPolygon", () => {
    const square: Point2D[] = [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 100 },
      { x: 0, y: 100 },
    ]

    it("detects inside and outside points accurately", () => {
      expect(isPointInPolygon({ x: 50, y: 50 }, square)).toBe(true)
      expect(isPointInPolygon({ x: 120, y: 50 }, square)).toBe(false)
      expect(isPointInPolygon({ x: -1, y: 10 }, square)).toBe(false)
    })

    it("handles concave polygons and degenerate vertex lists", () => {
      const lShape: Point2D[] = [
        { x: 0, y: 0 },
        { x: 100, y: 0 },
        { x: 100, y: 40 },
        { x: 40, y: 40 },
        { x: 40, y: 100 },
        { x: 0, y: 100 },
      ]
      expect(isPointInPolygon({ x: 20, y: 80 }, lShape)).toBe(true)
      expect(isPointInPolygon({ x: 80, y: 80 }, lShape)).toBe(false)
      expect(isPointInPolygon({ x: 0, y: 0 }, [{ x: 0, y: 0 }, { x: 10, y: 10 }])).toBe(false)
    })
  })
})
