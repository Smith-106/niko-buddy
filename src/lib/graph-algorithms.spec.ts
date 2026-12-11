// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, it, expect } from "vitest"
import type { GraphEdge, GraphNode } from "./wiki-graph"
import {
  clampLouvainResolution,
  computeNodeHops,
  computePageRank,
  findSharedNeighbors,
  findShortestPath,
  runLouvainClustering,
} from "./graph-algorithms"

function makeNode(id: string, label: string, linkCount = 1, community = 0): GraphNode {
  return {
    id,
    label,
    path: `wiki/${id}.md`,
    type: "character",
    community,
    linkCount,
  }
}

function makeEdge(source: string, target: string, relation = "COOPERATES", weight = 1): GraphEdge {
  return { source, target, relation, weight }
}

describe("graph-algorithms", () => {
  describe("clampLouvainResolution", () => {
    it("clamps bounds and rounds to 1 decimal place", () => {
      expect(clampLouvainResolution(0.01)).toBe(0.1)
      expect(clampLouvainResolution(5.8)).toBe(3.0)
      expect(clampLouvainResolution(1.26)).toBe(1.3)
      expect(clampLouvainResolution(Number.NaN)).toBe(1.0)
      expect(clampLouvainResolution(Number.POSITIVE_INFINITY)).toBe(1.0)
    })
  })

  describe("runLouvainClustering", () => {
    it("returns empty structures for an empty graph", () => {
      const res = runLouvainClustering([], [], 1.5)
      expect(res.resolution).toBe(1.5)
      expect(res.assignments.size).toBe(0)
      expect(res.communities).toEqual([])
    })

    it("separates two dense cliques with a weak bridge and orders topNodes by linkCount", () => {
      const nodes = [
        makeNode("a1", "林渊", 10),
        makeNode("a2", "苏晚", 4),
        makeNode("a3", "顾青", 3),
        makeNode("b1", "沈砚", 9),
        makeNode("b2", "陆寒", 5),
        makeNode("b3", "白霜", 2),
      ]
      const edges = [
        makeEdge("a1", "a2", "COOPERATES", 3),
        makeEdge("a2", "a3", "COOPERATES", 3),
        makeEdge("a1", "a3", "COOPERATES", 3),
        makeEdge("b1", "b2", "COOPERATES", 3),
        makeEdge("b2", "b3", "COOPERATES", 3),
        makeEdge("b1", "b3", "COOPERATES", 3),
        makeEdge("a1", "b1", "HOSTILE", 0.2),
      ]
      const res = runLouvainClustering(nodes, edges, 1.0)
      expect(res.assignments.size).toBe(6)
      expect(res.communities.length).toBeGreaterThanOrEqual(2)
      expect(res.assignments.get("a1")).toBe(res.assignments.get("a2"))
      expect(res.assignments.get("b1")).toBe(res.assignments.get("b2"))
      expect(res.assignments.get("a1")).not.toBe(res.assignments.get("b1"))
      const firstCluster = res.communities[0]
      expect(firstCluster.id).toBe(0)
      expect(firstCluster.cohesion).toBeGreaterThan(0.5)
      expect(["林渊", "沈砚"]).toContain(firstCluster.topNodes[0])
    })
    it("accumulates parallel edge weights cleanly without throwing", () => {
      const nodes = [makeNode("a", "A", 4), makeNode("b", "B", 4), makeNode("c", "C", 1)]
      const edges = [
        makeEdge("a", "b", "ALLY_OF", 2),
        makeEdge("a", "b", "KNOWS", 3),
        makeEdge("b", "a", "AFFECTS", 1),
        makeEdge("b", "c", "INVOLVES", 0.5),
      ]
      const res = runLouvainClustering(nodes, edges, 1.0)
      expect(res.assignments.size).toBe(3)
      expect(res.assignments.get("a")).toBe(res.assignments.get("b"))
    })
  })

  describe("computePageRank", () => {
    it("deduplicates repeated node IDs so ranks sum to 1", () => {
      const nodes = [makeNode("a", "A"), makeNode("a", "A-dup"), makeNode("b", "B")]
      const res = computePageRank(nodes, [makeEdge("a", "b")])
      expect(res.ranked).toHaveLength(2)
      const total = res.ranked.reduce((sum, entry) => sum + entry.rawScore, 0)
      expect(total).toBeCloseTo(1, 3)
    })

    it("returns empty results for empty graph", () => {
      const res = computePageRank([], [])
      expect(res.entries.size).toBe(0)
      expect(res.ranked).toEqual([])
    })

    it("ranks a star hub above leaf nodes and marks it High Impact", () => {
      const nodes = [
        makeNode("hub", "核心枢纽"),
        makeNode("l1", "叶1"),
        makeNode("l2", "叶2"),
        makeNode("l3", "叶3"),
        makeNode("l4", "叶4"),
        makeNode("l5", "叶5"),
      ]
      const edges = ["l1", "l2", "l3", "l4", "l5"].map((id) => makeEdge("hub", id))
      const res = computePageRank(nodes, edges)
      expect(res.ranked[0].nodeId).toBe("hub")
      expect(res.entries.get("hub")?.isHighImpact).toBe(true)
      expect(res.entries.get("hub")?.percent).toBe(100)
      expect((res.entries.get("hub")?.rawScore ?? 0)).toBeGreaterThan(
        res.entries.get("l1")?.rawScore ?? 0,
      )
      expect(res.entries.get("l5")?.isHighImpact).toBe(false)
    })

    it("handles isolated graphs safely", () => {
      const nodes = [makeNode("n1", "孤立1"), makeNode("n2", "孤立2")]
      const res = computePageRank(nodes, [])
      expect(res.ranked).toHaveLength(2)
      expect(res.entries.get("n1")?.percent).toBe(100)
    })
  })

  describe("findShortestPath", () => {
    const nodes = [
      makeNode("a", "A"),
      makeNode("b", "B"),
      makeNode("c", "C"),
      makeNode("d", "D"),
      makeNode("z", "Z"),
    ]
    const edges = [
      makeEdge("a", "b", "COOPERATES"),
      makeEdge("c", "b", "HOSTILE"),
      makeEdge("c", "d", "REVEALS"),
    ]

    it("finds shortest path traversing both outgoing and incoming edges", () => {
      const path = findShortestPath(nodes, edges, "a", "d")
      expect(path.found).toBe(true)
      expect(path.nodeIds).toEqual(["a", "b", "c", "d"])
      expect(path.hops).toHaveLength(3)
      expect(path.hops[0]).toMatchObject({ fromId: "a", toId: "b", direction: "outgoing", relation: "COOPERATES" })
      expect(path.hops[1]).toMatchObject({ fromId: "b", toId: "c", direction: "incoming", relation: "HOSTILE" })
      expect(path.hops[2]).toMatchObject({ fromId: "c", toId: "d", direction: "outgoing", relation: "REVEALS" })
      expect(path.edgeKeys).toHaveLength(3)
    })

    it("returns found=false when disconnected or missing node", () => {
      expect(findShortestPath(nodes, edges, "a", "z").found).toBe(false)
      expect(findShortestPath(nodes, edges, "missing", "a").found).toBe(false)
    })

    it("returns 0-hop path when start equals end", () => {
      const same = findShortestPath(nodes, edges, "a", "a")
      expect(same.found).toBe(true)
      expect(same.nodeIds).toEqual(["a"])
      expect(same.hops).toEqual([])
    })
  })

  describe("findSharedNeighbors & computeNodeHops", () => {
    const edges = [
      makeEdge("a", "m1"),
      makeEdge("a", "m2"),
      makeEdge("b", "m1"),
      makeEdge("b", "m3"),
      makeEdge("m1", "x"),
    ]

    it("computes shared direct neighbors excluding selected nodes", () => {
      expect(findSharedNeighbors(edges, ["a", "b"])).toEqual(["m1"])
      expect(findSharedNeighbors(edges, ["a"])).toEqual([])
    })

    it("computes hop distance map up to maxDepth", () => {
      const hops = computeNodeHops(edges, "a", 2)
      expect(hops.get("a")).toBe(0)
      expect(hops.get("m1")).toBe(1)
      expect(hops.get("m2")).toBe(1)
      expect(hops.get("b")).toBe(2)
      expect(hops.get("x")).toBe(2)
      expect(hops.has("m3")).toBe(false)
      expect(computeNodeHops(edges, null, 2).size).toBe(0)
    })
  })
})
