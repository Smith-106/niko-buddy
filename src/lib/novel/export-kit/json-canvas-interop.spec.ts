import { describe, expect, it } from "vitest"
import type { CommunityInfo, GraphEdge, GraphNode } from "@/lib/wiki-graph"
import { graphToJsonCanvas, jsonCanvasToGraph, parseJsonCanvas, previewJsonCanvasImport, serializeJsonCanvas } from "@/lib/novel/export-kit"

const SAMPLE_NODES: GraphNode[] = [
  {
    id: "char:lin",
    label: "林烬",
    type: "character",
    path: "/proj/wiki/characters/lin.md",
    linkCount: 2,
    community: 0,
    sources: ["ch-1"],
  },
  {
    id: "concept:seal",
    label: "古玉封印",
    type: "concept",
    path: "",
    linkCount: 1,
    community: 0,
  },
  {
    id: "src:ref",
    label: "参考资料",
    type: "source",
    path: "https://example.com/lore",
    linkCount: 1,
    community: 1,
  },
]

const SAMPLE_EDGES: GraphEdge[] = [
  {
    source: "char:lin",
    target: "concept:seal",
    weight: 3,
    relation: "SUSPECTS",
    confidence: 0.92,
    sources: ["ch-1"],
  },
  {
    source: "char:lin",
    target: "src:ref",
    weight: 1,
    relation: "APPEARS_IN",
  },
]

const SAMPLE_COMMUNITIES: CommunityInfo[] = [
  { id: 0, nodeCount: 2, cohesion: 1, topNodes: ["林烬", "古玉封印"] },
  { id: 1, nodeCount: 1, cohesion: 1, topNodes: ["参考资料"] },
]

describe("json-canvas-interop (MIT JSON Canvas 1.0)", () => {
  it("exports file/text/link/group nodes and edges losslessly via round-trip", () => {
    const canvas = graphToJsonCanvas(SAMPLE_NODES, SAMPLE_EDGES, {
      communities: SAMPLE_COMMUNITIES,
      projectPath: "/proj",
    })

    const types = new Set(canvas.nodes.map((n) => n.type))
    expect(types.has("file")).toBe(true)
    expect(types.has("text")).toBe(true)
    expect(types.has("link")).toBe(true)
    expect(types.has("group")).toBe(true)
    expect(canvas.groups?.length).toBe(2)

    const fileNode = canvas.nodes.find((n) => n.id === "char:lin")
    expect(fileNode).toMatchObject({ type: "file", file: "wiki/characters/lin.md" })

    const serialized = serializeJsonCanvas(canvas)
    const parsed = parseJsonCanvas(serialized)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return

    expect(parsed.groups.length).toBe(2)
    expect(parsed.canvas.edges[0]).toMatchObject({
      fromNode: "char:lin",
      toNode: "concept:seal",
      label: "SUSPECTS",
      toEnd: "arrow",
    })
    expect(["top", "right", "bottom", "left"]).toContain(parsed.canvas.edges[0].fromSide)
    expect(["top", "right", "bottom", "left"]).toContain(parsed.canvas.edges[0].toSide)

    const restored = jsonCanvasToGraph(parsed.canvas)
    expect(restored.nodes).toEqual(SAMPLE_NODES)
    expect(restored.edges).toEqual(SAMPLE_EDGES)
  })

  it("imports third-party Obsidian JSON Canvas 1.0 files without nikoMeta", () => {
    const external = JSON.stringify({
      nodes: [
        { id: "grp-1", type: "group", x: 0, y: 0, width: 500, height: 300, label: "第一卷" },
        { id: "n1", type: "text", x: 20, y: 40, width: 180, height: 80, text: "# 主角觉醒\n剧情节点", color: "1" },
        { id: "n2", type: "file", x: 240, y: 40, width: 180, height: 80, file: "wiki/chapters/ch-01.md" },
        { id: "n3", type: "link", x: 600, y: 40, width: 180, height: 80, url: "https://jsoncanvas.org" },
      ],
      edges: [
        { id: "e1", fromNode: "n1", fromSide: "right", toNode: "n2", toSide: "left", label: "推动" },
      ],
    })

    const parsed = parseJsonCanvas(external)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return

    const graph = jsonCanvasToGraph(parsed.canvas)
    expect(graph.groups.length).toBe(1)
    expect(graph.nodes).toHaveLength(3)
    expect(graph.nodes.find((n) => n.id === "n1")).toMatchObject({
      label: "主角觉醒",
      type: "character",
      community: 0,
      linkCount: 1,
    })
    expect(graph.nodes.find((n) => n.id === "n2")).toMatchObject({
      label: "ch-01",
      type: "chapter",
      path: "wiki/chapters/ch-01.md",
      community: 0,
    })
    expect(graph.nodes.find((n) => n.id === "n3")).toMatchObject({
      type: "source",
      path: "https://jsoncanvas.org",
    })
    expect(graph.edges).toEqual([{ source: "n1", target: "n2", weight: 1, relation: "推动" }])
  })

  it("strictly rejects malformed JSON, invalid node fields, dangling edges, and duplicate ids", () => {
    expect(parseJsonCanvas("{not-json")).toMatchObject({ ok: false })
    expect(parseJsonCanvas([])).toMatchObject({ ok: false })

    const dupNodes = parseJsonCanvas({
      nodes: [
        { id: "a", type: "text", x: 0, y: 0, width: 100, height: 80, text: "hi" },
        { id: "a", type: "text", x: 10, y: 10, width: 100, height: 80, text: "dup" },
      ],
    })
    expect(dupNodes.ok).toBe(false)

    const missingFields = parseJsonCanvas({
      nodes: [
        { id: "f1", type: "file", x: 0, y: 0, width: 100, height: 80, file: "" },
        { id: "l1", type: "link", x: 0, y: 0, width: 0, height: 80, url: "https://a.b" },
        { id: "g1", type: "group", x: 0, y: 0, width: 100, height: 80, backgroundStyle: "tile" },
      ],
    })
    expect(missingFields.ok).toBe(false)

    const badEdge = parseJsonCanvas({
      nodes: [{ id: "n1", type: "text", x: 0, y: 0, width: 100, height: 80, text: "ok" }],
      edges: [{ id: "e1", fromNode: "n1", toNode: "missing", fromSide: "center" }],
    })
    expect(badEdge.ok).toBe(false)
    if (!badEdge.ok) {
      expect(badEdge.errors.some((e) => e.includes("toNode"))).toBe(true)
      expect(badEdge.errors.some((e) => e.includes("fromSide"))).toBe(true)
    }
  })

  it("computes non-destructive import preview and merges new/updated nodes and edges", () => {
    const incoming = graphToJsonCanvas(
      [
        { ...SAMPLE_NODES[0], label: "林烬（觉醒）" },
        SAMPLE_NODES[1],
        { id: "loc:tower", label: "镇魔塔", type: "location", path: "/proj/wiki/locations/tower.md", linkCount: 1, community: 0 },
      ],
      [
        SAMPLE_EDGES[0],
        { source: "char:lin", target: "loc:tower", weight: 2, relation: "HAPPENS_IN" },
      ],
    )

    const preview = previewJsonCanvasImport(SAMPLE_NODES, SAMPLE_EDGES, incoming)
    expect(preview.updatedNodes.map((n) => n.id)).toEqual(["char:lin"])
    expect(preview.addedNodes.map((n) => n.id)).toEqual(["loc:tower"])
    expect(preview.unchangedNodeCount).toBe(1)
    expect(preview.addedEdges).toHaveLength(1)
    expect(preview.skippedEdgeCount).toBe(1)
    expect(preview.mergedNodes).toHaveLength(4)
    expect(preview.mergedEdges).toHaveLength(3)
    // 原数组不被原地修改
    expect(SAMPLE_NODES[0].label).toBe("林烬")
  })

  it("validates malformed top-level, node, group, and edge attributes and preserves standalone groups", () => {
    expect(parseJsonCanvas({ nodes: "bad", edges: "bad", groups: "bad" }).ok).toBe(false)
    const badNodes = parseJsonCanvas({
      nodes: [
        null,
        { id: "", type: "text" },
        { id: "t1", type: "unknown", x: 0, y: 0, width: 10, height: 10 },
        { id: "t2", type: "text", x: "0", y: 0, width: 10, height: 10 },
        { id: "t3", type: "text", x: 0, y: 0, width: 10, height: 10, color: "red", text: "x" },
        { id: "t4", type: "text", x: 0, y: 0, width: 10, height: 10, text: 123 },
        { id: "f2", type: "file", x: 0, y: 0, width: 10, height: 10, file: "a.md", subpath: "no-hash" },
        { id: "l2", type: "link", x: 0, y: 0, width: 10, height: 10, url: "" },
        { id: "g1", type: "group", x: 0, y: 0, width: 10, height: 10, label: 1 },
        { id: "g2", type: "group", x: 0, y: 0, width: 10, height: 10, background: 2 },
        { id: "ok", type: "text", x: 0, y: 0, width: 10, height: 10, text: "valid" },
      ],
      edges: [
        "bad-edge",
        { id: "", fromNode: "ok", toNode: "ok" },
        { id: "e1", fromNode: "missing", toNode: "ok", toSide: "mid", fromEnd: "x", toEnd: "y", label: 1, color: "bad" },
        { id: "e2", fromNode: "ok", toNode: "ok" },
        { id: "e2", fromNode: "ok", toNode: "ok" },
      ],
    })
    expect(badNodes.ok).toBe(false)

    const withGroups = parseJsonCanvas({
      nodes: [{ id: "g1", type: "group", x: 0, y: 0, width: 100, height: 100, label: "组1" }],
      groups: [{ id: "g1", type: "group", x: 0, y: 0, width: 100, height: 100 }, { id: "g2", x: 10, y: 10, width: 50, height: 50 }],
      edges: [],
    })
    expect(withGroups.ok).toBe(true)
    if (withGroups.ok) {
      const g = jsonCanvasToGraph({ nodes: [], edges: [], groups: withGroups.groups })
      expect(g.groups).toHaveLength(2)
    }
  })
})
