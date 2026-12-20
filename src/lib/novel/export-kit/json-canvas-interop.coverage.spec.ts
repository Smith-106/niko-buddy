// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, describe, expect, it, vi } from "vitest"
import type { GraphEdge, GraphNode } from "@/lib/wiki-graph"
import {
  graphToJsonCanvas,
  jsonCanvasToGraph,
  parseJsonCanvas,
  previewJsonCanvasImport,
  type JsonCanvasDocument,
} from "./json-canvas-interop"

afterEach(() => {
  vi.restoreAllMocks()
})

function makeNode(overrides: Partial<GraphNode> & Pick<GraphNode, "id">): GraphNode {
  return {
    id: overrides.id,
    label: overrides.label ?? overrides.id,
    type: overrides.type ?? "character",
    path: overrides.path ?? "",
    linkCount: overrides.linkCount ?? 0,
    community: overrides.community ?? 0,
    ...(overrides.sources !== undefined ? { sources: overrides.sources } : {}),
  }
}

describe("json-canvas-interop coverage", () => {
  it("parseJsonCanvas handles invalid colors, non-object meta, non-string ids, omitted arrays, and non-Error JSON throw", () => {
    const emptyDoc = parseJsonCanvas({})
    expect(emptyDoc.ok).toBe(true)
    if (emptyDoc.ok) {
      expect(emptyDoc.canvas.nodes).toEqual([])
      expect(emptyDoc.canvas.edges).toEqual([])
      expect(emptyDoc.groups).toEqual([])
    }

    const badColorAndIds = parseJsonCanvas({
      nodes: [
        { id: 123, type: "text", x: 0, y: 0, width: 100, height: 50, text: "bad id" },
        { id: "n-num-color", type: "text", x: 0, y: 0, width: 100, height: 50, text: "c", color: 1 },
        { id: "n-blank-color", type: "text", x: 0, y: 0, width: 100, height: 50, text: "c", color: "   " },
        { id: "n1", type: "text", x: 0, y: 0, width: 100, height: 50, text: "ok" },
      ],
      edges: [
        { id: 42, fromNode: "n1", toNode: "n1" },
      ],
    })
    expect(badColorAndIds.ok).toBe(false)
    if (!badColorAndIds.ok) {
      expect(badColorAndIds.errors.some((e) => e.includes("nodes[0].id"))).toBe(true)
      expect(badColorAndIds.errors.some((e) => e.includes("n-num-color"))).toBe(true)
      expect(badColorAndIds.errors.some((e) => e.includes("n-blank-color"))).toBe(true)
      expect(badColorAndIds.errors.some((e) => e.includes("edges[0].id"))).toBe(true)
    }

    const rich = parseJsonCanvas({
      nodes: [
        {
          id: "f1",
          type: "file",
          file: "wiki/characters/hero.md",
          subpath: "#bio",
          x: 0,
          y: 0,
          width: 120,
          height: 60,
          nikoMeta: "not-an-object",
        },
        {
          id: "t1",
          type: "text",
          text: "hello",
          x: 150,
          y: 0,
          width: 120,
          height: 60,
          nikoMeta: {
            label: 1,
            nodeType: null,
            rawPath: false,
            linkCount: Number.NaN,
            community: Number.POSITIVE_INFINITY,
            sources: ["s1", 2],
          },
        },
        {
          id: "g1",
          type: "group",
          x: 0,
          y: 0,
          width: 300,
          height: 200,
          background: "bg.png",
          backgroundStyle: "cover",
        },
        {
          id: "dup-id",
          type: "text",
          text: "same id as group entry",
          x: 10,
          y: 10,
          width: 80,
          height: 40,
        },
      ],
      groups: [
        { id: "g-explicit", type: "group", x: 0, y: 0, width: 100, height: 100 },
        { id: "g-text", type: "text", text: "not a group", x: 0, y: 0, width: 100, height: 100 },
        { id: "dup-id", x: 0, y: 0, width: 200, height: 120 },
      ],
      edges: [
        {
          id: "e1",
          fromNode: "f1",
          toNode: "t1",
          color: "#aabbcc",
          nikoMeta: "bad-edge-meta",
        },
        {
          id: "e2",
          fromNode: "t1",
          toNode: "f1",
          nikoMeta: {
            weight: Number.NaN,
            relation: 999,
            confidence: 0.8,
            sources: ["ch1", 404],
          },
        },
      ],
    })
    expect(rich.ok).toBe(true)
    if (rich.ok) {
      const f1 = rich.canvas.nodes.find((n) => n.id === "f1")
      expect(f1?.type === "file" ? f1.subpath : undefined).toBe("#bio")
      expect(f1?.nikoMeta).toBeUndefined()
      const t1 = rich.canvas.nodes.find((n) => n.id === "t1")
      expect(t1?.nikoMeta).toEqual({ sources: ["s1"] })
      const g1 = rich.canvas.nodes.find((n) => n.id === "g1")
      expect(g1?.type === "group" ? [g1.background, g1.backgroundStyle] : []).toEqual(["bg.png", "cover"])
      expect(rich.groups.map((g) => g.id)).toContain("dup-id")
      expect(rich.groups.map((g) => g.id)).toContain("g-explicit")
      expect(rich.groups.map((g) => g.id)).not.toContain("g-text")
      expect(rich.canvas.nodes.filter((n) => n.id === "dup-id")).toHaveLength(1)
      expect(rich.canvas.edges[0]?.color).toBe("#aabbcc")
      expect(rich.canvas.edges[0]?.nikoMeta).toBeUndefined()
      expect(rich.canvas.edges[1]?.nikoMeta).toEqual({ confidence: 0.8, sources: ["ch1"] })
    }

    const badGroup = parseJsonCanvas({
      nodes: [],
      groups: [null, { id: 99, x: 0, y: 0, width: 50, height: 50 }],
    })
    expect(badGroup.ok).toBe(false)

    vi.spyOn(JSON, "parse").mockImplementationOnce(() => {
      throw "non-error-throw"
    })
    const nonErr = parseJsonCanvas("{")
    expect(nonErr).toEqual({ ok: false, errors: ["JSON 解析失败：non-error-throw"] })
  })

  it("graphToJsonCanvas handles reverse/vertical edge sides, external path, colliding group id, empty label, dangling edge, and empty/missing relation", () => {
    const nodes: GraphNode[] = [
      makeNode({ id: "a", label: "", path: "", community: 0 }),
      makeNode({ id: "b", label: "B", path: "/other/dir/b.md", community: 0 }),
      makeNode({ id: "c", label: "C", path: "/proj/wiki/c.md", community: 0 }),
      makeNode({ id: "group:community-0", label: "Collide", path: "", community: 0 }),
    ]
    const edges: GraphEdge[] = [
      { source: "b", target: "a", weight: 1 },
      { source: "c", target: "a", weight: 2, relation: "" },
      { source: "a", target: "c", weight: 1, relation: "links" },
      { source: "missing", target: "a", weight: 1 },
      { source: "a", target: "missing", weight: 1 },
    ]
    const doc = graphToJsonCanvas(nodes, edges, { projectPath: "/proj" })
    expect(doc.groups?.[0]?.id).toBe("group:community-0-grp")

    const nodeA = doc.nodes.find((n) => n.id === "a")
    expect(nodeA?.type === "text" ? nodeA.text : "").toBe("a")
    const nodeB = doc.nodes.find((n) => n.id === "b")
    expect(nodeB?.type === "file" ? nodeB.file : "").toBe("/other/dir/b.md")
    const nodeC = doc.nodes.find((n) => n.id === "c")
    expect(nodeC?.type === "file" ? nodeC.file : "").toBe("wiki/c.md")

    expect(doc.edges).toHaveLength(3)
    expect(doc.edges[0]?.fromSide).toBe("left")
    expect(doc.edges[0]?.toSide).toBe("right")
    expect(doc.edges[0]?.label).toBeUndefined()
    expect(doc.edges[0]?.nikoMeta?.relation).toBeUndefined()

    expect(doc.edges[1]?.fromSide).toBe("top")
    expect(doc.edges[1]?.toSide).toBe("bottom")
    expect(doc.edges[1]?.label).toBeUndefined()
    expect(doc.edges[1]?.nikoMeta?.relation).toBe("")

    expect(doc.edges[2]?.fromSide).toBe("bottom")
    expect(doc.edges[2]?.toSide).toBe("top")
  })

  it("jsonCanvasToGraph infers outline/event/entity/concept types, dot-md and blank-text fallbacks, missing groups, and skips non-entity edges", () => {
    const canvas: JsonCanvasDocument = {
      nodes: [
        { id: "grp", type: "group", x: 0, y: 0, width: 500, height: 500 },
        { id: "f-outline", type: "file", file: "wiki/outlines/arc1.md", x: 10, y: 10, width: 100, height: 50 },
        { id: "f-event", type: "file", file: "wiki/events/battle.md", x: 10, y: 80, width: 100, height: 50 },
        { id: "f-entity", type: "file", file: "wiki/misc/.md", x: 10, y: 150, width: 100, height: 50 },
        { id: "t-blank", type: "text", text: "   \n###   \n", x: 10, y: 220, width: 100, height: 50 },
      ],
      edges: [
        { id: "e-grp", fromNode: "grp", toNode: "f-outline" },
        { id: "e-miss", fromNode: "f-outline", toNode: "nope" },
        { id: "e-bare", fromNode: "f-outline", toNode: "f-event" },
      ],
    }

    const graph = jsonCanvasToGraph(canvas)
    const byId = new Map(graph.nodes.map((n) => [n.id, n]))
    expect(byId.get("f-outline")?.type).toBe("outline")
    expect(byId.get("f-event")?.type).toBe("event")
    expect(byId.get("f-entity")).toMatchObject({ label: "f-entity", type: "entity" })
    expect(byId.get("t-blank")).toMatchObject({ label: "t-blank", type: "concept" })
    expect(graph.edges).toEqual([{ source: "f-outline", target: "f-event", weight: 1 }])
  })

  it("previewJsonCanvasImport keeps existing label/type/path when imported values are empty and handles edges without relation", () => {
    const existingNodes: GraphNode[] = [
      makeNode({ id: "n1", label: "KeepLabel", type: "character", path: "wiki/characters/n1.md", community: 0 }),
      makeNode({ id: "n2", label: "N2", type: "event", path: "wiki/events/n2.md", community: 0 }),
    ]
    const existingEdges: GraphEdge[] = [
      { source: "n1", target: "n2", weight: 1 },
    ]
    const canvas: JsonCanvasDocument = {
      nodes: [
        {
          id: "n1",
          type: "text",
          text: "ignored",
          x: 0,
          y: 0,
          width: 100,
          height: 50,
          nikoMeta: { label: "", nodeType: "", rawPath: "", community: 2 },
        },
        {
          id: "n2",
          type: "file",
          file: "wiki/events/n2.md",
          x: 200,
          y: 0,
          width: 100,
          height: 50,
          nikoMeta: { label: "N2-Updated", nodeType: "event", rawPath: "wiki/events/n2.md", community: 0, sources: ["s"] },
        },
      ],
      edges: [
        { id: "e-dup", fromNode: "n1", toNode: "n2" },
        { id: "e-new", fromNode: "n2", toNode: "n1" },
      ],
    }

    const preview = previewJsonCanvasImport(existingNodes, existingEdges, canvas)
    const updated1 = preview.updatedNodes.find((n) => n.id === "n1")
    expect(updated1).toMatchObject({
      label: "KeepLabel",
      type: "character",
      path: "wiki/characters/n1.md",
      community: 2,
    })
    expect(updated1?.sources).toBeUndefined()
    const updated2 = preview.updatedNodes.find((n) => n.id === "n2")
    expect(updated2?.sources).toEqual(["s"])
    expect(preview.skippedEdgeCount).toBe(1)
    expect(preview.addedEdges).toHaveLength(1)
  })
})
