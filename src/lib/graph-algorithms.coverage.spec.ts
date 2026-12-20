import { describe, expect, it } from "vitest"
import { computeNodeHops, computePageRank, findSharedNeighbors, findShortestPath, runLouvainClustering } from "./graph-algorithms"
import type { GraphEdge, GraphNode } from "./wiki-graph"

function mkNode(id: string): GraphNode {
  return { id, label: id, type: "entity", path: `/wiki/${id}.md`, linkCount: 0, community: 0 }
}

describe("graph-algorithms coverage branches", () => {
  it("computePageRank handles self-loops, unknown endpoints, NaN weights, dangling nodes, and tie-breaking", () => {
    const nodes = [mkNode("b"), mkNode("a"), mkNode("dangling")]
    const edges: GraphEdge[] = [
      { source: "a", target: "a", weight: 1, relation: "self" },
      { source: "a", target: "missing", weight: 1, relation: "ghost" },
      { source: "a", target: "b", weight: Number.NaN, relation: "peer" },
    ]
    const res = computePageRank(nodes, edges, { iterations: 5 })
    expect(res.ranked).toHaveLength(3)
    expect(res.entries.get("a")?.isHighImpact).toBe(true)
    expect(res.entries.get("dangling")?.isHighImpact).toBe(false)
  })

  it("findShortestPath handles empty ids, unknown nodes, same node, disconnected nodes, self-loops, and missing relation", () => {
    const nodes = [mkNode("n1"), mkNode("n2"), mkNode("n3")]
    const edges: GraphEdge[] = [
      { source: "n1", target: "n1", weight: 1 },
      { source: "n1", target: "ghost", weight: 1 },
      { source: "n1", target: "n2", weight: 1 },
    ]
    expect(findShortestPath(nodes, edges, "", "n2").found).toBe(false)
    expect(findShortestPath(nodes, edges, "n1", "ghost").found).toBe(false)
    expect(findShortestPath(nodes, edges, "n1", "n1")).toMatchObject({ found: true, nodeIds: ["n1"], hops: [] })
    expect(findShortestPath(nodes, edges, "n1", "n3").found).toBe(false)

    const hit = findShortestPath(nodes, edges, "n2", "n1")
    expect(hit.found).toBe(true)
    expect(hit.hops[0]?.direction).toBe("incoming")
    expect(hit.hops[0]?.relation).toBe("")
  })

  it("detectCommunities covers self-loops, unknown endpoints, zero weights, duplicate reverse edges, and fallback labels", () => {
    const nodes: GraphNode[] = [
      { id: "x", label: "", type: "entity", path: "/wiki/x.md", linkCount: 2, community: 0 },
      { id: "y", label: "Y", type: "entity", path: "/wiki/y.md", linkCount: 1, community: 0 },
      { id: "solo", label: "Solo", type: "entity", path: "/wiki/solo.md", linkCount: 0, community: 0 },
    ]
    const edges: GraphEdge[] = [
      { source: "x", target: "x", weight: 1 },
      { source: "x", target: "missing", weight: 1 },
      { source: "x", target: "y", weight: 0 },
      { source: "y", target: "x", weight: 2 },
    ]
    const res = runLouvainClustering(nodes, edges)
    expect(res.communities.length).toBeGreaterThanOrEqual(2)
    expect(res.communities.flatMap((c) => c.topNodes)).toContain("x")
    expect(res.assignments.get("solo")).toBeTypeOf("number")
  })

  it("findSharedNeighbors and computeNodeHops cover self-loops, isolated nodes, empty origin, and maxHops", () => {
    const edges: GraphEdge[] = [
      { source: "a", target: "a", weight: 1 },
      { source: "a", target: "m", weight: 1 },
      { source: "m", target: "b", weight: 1 },
      { source: "m", target: "c", weight: 1 },
    ]
    expect(findSharedNeighbors(edges, ["a"])).toEqual([])
    expect(findSharedNeighbors(edges, ["a", "b"])).toEqual(["m"])
    expect(findSharedNeighbors(edges, ["isolated", "b"])).toEqual([])

    expect(computeNodeHops(edges, null).size).toBe(0)
    const hops = computeNodeHops(edges, "a", 1)
    expect(hops.get("a")).toBe(0)
    expect(hops.get("m")).toBe(1)
    expect(hops.has("b")).toBe(false)
  })
})
