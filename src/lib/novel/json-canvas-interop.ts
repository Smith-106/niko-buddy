/**
 * json-canvas-interop.ts — MIT JSON Canvas 1.0 规范双向无损互通层。
 *
 * 严格遵循 JSON Canvas Spec 1.0（nodes: text/file/link/group，edges:
 * fromNode/toNode/fromSide/toSide/label，groups 分组）。支持导出、严格校验、
 * 第三方 `.canvas` 兼容导入以及导入预览合并（Draft-first，不直接写盘）。
 *
 * @license MIT © Niko Buddy
 */
import type { CommunityInfo, GraphEdge, GraphNode } from "@/lib/wiki-graph"

export type JsonCanvasSide = "top" | "right" | "bottom" | "left"
export type JsonCanvasEnd = "none" | "arrow"
export type JsonCanvasBackgroundStyle = "cover" | "ratio" | "repeat"
export type JsonCanvasNodeType = "text" | "file" | "link" | "group"

export interface JsonCanvasNodeMeta {
  readonly label?: string
  readonly nodeType?: string
  readonly rawPath?: string
  readonly linkCount?: number
  readonly community?: number
  readonly sources?: readonly string[]
}

export interface JsonCanvasEdgeMeta {
  readonly weight?: number
  readonly relation?: string
  readonly confidence?: number
  readonly sources?: readonly string[]
}

export interface JsonCanvasNodeBase {
  id: string
  type: JsonCanvasNodeType
  x: number
  y: number
  width: number
  height: number
  color?: string
  nikoMeta?: JsonCanvasNodeMeta
}

export interface JsonCanvasTextNode extends JsonCanvasNodeBase {
  type: "text"
  text: string
}

export interface JsonCanvasFileNode extends JsonCanvasNodeBase {
  type: "file"
  file: string
  subpath?: string
}

export interface JsonCanvasLinkNode extends JsonCanvasNodeBase {
  type: "link"
  url: string
}

export interface JsonCanvasGroupNode extends JsonCanvasNodeBase {
  type: "group"
  label?: string
  background?: string
  backgroundStyle?: JsonCanvasBackgroundStyle
}

export type JsonCanvasNode =
  | JsonCanvasTextNode
  | JsonCanvasFileNode
  | JsonCanvasLinkNode
  | JsonCanvasGroupNode

export interface JsonCanvasEdge {
  id: string
  fromNode: string
  fromSide?: JsonCanvasSide
  fromEnd?: JsonCanvasEnd
  toNode: string
  toSide?: JsonCanvasSide
  toEnd?: JsonCanvasEnd
  color?: string
  label?: string
  nikoMeta?: JsonCanvasEdgeMeta
}

export interface JsonCanvasDocument {
  nodes: JsonCanvasNode[]
  edges: JsonCanvasEdge[]
  groups?: JsonCanvasGroupNode[]
}

export type JsonCanvasParseResult =
  | { ok: true; canvas: JsonCanvasDocument; groups: JsonCanvasGroupNode[] }
  | { ok: false; errors: string[] }

export interface GraphToJsonCanvasOptions {
  communities?: readonly CommunityInfo[]
  projectPath?: string
}

export interface JsonCanvasImportPreview {
  addedNodes: GraphNode[]
  updatedNodes: GraphNode[]
  unchangedNodeCount: number
  addedEdges: GraphEdge[]
  skippedEdgeCount: number
  groups: JsonCanvasGroupNode[]
  mergedNodes: GraphNode[]
  mergedEdges: GraphEdge[]
}

const VALID_SIDES = new Set<string>(["top", "right", "bottom", "left"])
const VALID_ENDS = new Set<string>(["none", "arrow"])
const VALID_BG_STYLES = new Set<string>(["cover", "ratio", "repeat"])
const TYPE_TO_CANVAS_COLOR: Readonly<Record<string, string>> = {
  character: "1",
  event: "2",
  chapter: "5",
  location: "4",
  foreshadowing: "6",
  organization: "3",
  item: "3",
  secret: "6",
  conflict: "1",
}
const CANVAS_COLOR_TO_TYPE: Readonly<Record<string, string>> = {
  "1": "character",
  "2": "event",
  "3": "organization",
  "4": "location",
  "5": "chapter",
  "6": "foreshadowing",
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function isFiniteNum(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value)
}

function isValidColor(value: unknown): value is string {
  if (typeof value !== "string" || !value.trim()) return false
  return /^[1-6]$/.test(value) || /^#[0-9a-fA-F]{3,8}$/.test(value)
}

function validateNodeMeta(raw: unknown): JsonCanvasNodeMeta | undefined {
  const rec = asRecord(raw)
  if (!rec) return undefined
  return {
    ...(typeof rec.label === "string" ? { label: rec.label } : {}),
    ...(typeof rec.nodeType === "string" ? { nodeType: rec.nodeType } : {}),
    ...(typeof rec.rawPath === "string" ? { rawPath: rec.rawPath } : {}),
    ...(isFiniteNum(rec.linkCount) ? { linkCount: rec.linkCount } : {}),
    ...(isFiniteNum(rec.community) ? { community: rec.community } : {}),
    ...(Array.isArray(rec.sources)
      ? { sources: rec.sources.filter((s): s is string => typeof s === "string") }
      : {}),
  }
}

function validateEdgeMeta(raw: unknown): JsonCanvasEdgeMeta | undefined {
  const rec = asRecord(raw)
  if (!rec) return undefined
  return {
    ...(isFiniteNum(rec.weight) ? { weight: rec.weight } : {}),
    ...(typeof rec.relation === "string" ? { relation: rec.relation } : {}),
    ...(isFiniteNum(rec.confidence) ? { confidence: rec.confidence } : {}),
    ...(Array.isArray(rec.sources)
      ? { sources: rec.sources.filter((s): s is string => typeof s === "string") }
      : {}),
  }
}

function validateCanvasNode(
  raw: unknown,
  index: number,
  seenIds: Set<string>,
  errors: string[],
  forceGroup = false,
): JsonCanvasNode | null {
  const rec = asRecord(raw)
  if (!rec) {
    errors.push(`nodes[${index}] 必须为对象`)
    return null
  }
  const id = typeof rec.id === "string" ? rec.id.trim() : ""
  if (!id) {
    errors.push(`nodes[${index}].id 必须为非空字符串`)
    return null
  }
  if (seenIds.has(id)) {
    errors.push(`nodes[${index}].id「${id}」重复`)
    return null
  }
  const type = forceGroup ? (rec.type === undefined ? "group" : rec.type) : rec.type
  if (type !== "text" && type !== "file" && type !== "link" && type !== "group") {
    errors.push(`nodes[${index}]（「${id}」）type 非法：${String(rec.type)}`)
    return null
  }
  if (!isFiniteNum(rec.x) || !isFiniteNum(rec.y) || !isFiniteNum(rec.width) || !isFiniteNum(rec.height)) {
    errors.push(`nodes[${index}]（「${id}」）x/y/width/height 必须为有限数字`)
    return null
  }
  if (rec.width <= 0 || rec.height <= 0) {
    errors.push(`nodes[${index}]（「${id}」）width 与 height 必须大于 0`)
    return null
  }
  if (rec.color !== undefined && !isValidColor(rec.color)) {
    errors.push(`nodes[${index}]（「${id}」）color 非法：${String(rec.color)}`)
    return null
  }

  seenIds.add(id)
  const base: JsonCanvasNodeBase = {
    id,
    type,
    x: rec.x,
    y: rec.y,
    width: rec.width,
    height: rec.height,
    ...(typeof rec.color === "string" ? { color: rec.color } : {}),
    ...(rec.nikoMeta !== undefined ? { nikoMeta: validateNodeMeta(rec.nikoMeta) } : {}),
  }

  if (type === "text") {
    if (typeof rec.text !== "string") {
      errors.push(`text 节点「${id}」缺少字符串字段 text`)
      return null
    }
    return { ...base, type: "text", text: rec.text }
  }
  if (type === "file") {
    if (typeof rec.file !== "string" || !rec.file.trim()) {
      errors.push(`file 节点「${id}」缺少非空字符串字段 file`)
      return null
    }
    if (rec.subpath !== undefined && (typeof rec.subpath !== "string" || !rec.subpath.startsWith("#"))) {
      errors.push(`file 节点「${id}」subpath 必须以 # 开头`)
      return null
    }
    return {
      ...base,
      type: "file",
      file: rec.file,
      ...(typeof rec.subpath === "string" ? { subpath: rec.subpath } : {}),
    }
  }
  if (type === "link") {
    if (typeof rec.url !== "string" || !rec.url.trim()) {
      errors.push(`link 节点「${id}」缺少非空字符串字段 url`)
      return null
    }
    return { ...base, type: "link", url: rec.url }
  }

  if (rec.label !== undefined && typeof rec.label !== "string") {
    errors.push(`group 节点「${id}」label 必须为字符串`)
    return null
  }
  if (rec.background !== undefined && typeof rec.background !== "string") {
    errors.push(`group 节点「${id}」background 必须为字符串`)
    return null
  }
  if (rec.backgroundStyle !== undefined && (typeof rec.backgroundStyle !== "string" || !VALID_BG_STYLES.has(rec.backgroundStyle))) {
    errors.push(`group 节点「${id}」backgroundStyle 非法`)
    return null
  }
  return {
    ...base,
    type: "group",
    ...(typeof rec.label === "string" ? { label: rec.label } : {}),
    ...(typeof rec.background === "string" ? { background: rec.background } : {}),
    ...(typeof rec.backgroundStyle === "string"
      ? { backgroundStyle: rec.backgroundStyle as JsonCanvasBackgroundStyle }
      : {}),
  }
}

function validateCanvasEdge(
  raw: unknown,
  index: number,
  seenIds: Set<string>,
  nodeIds: Set<string>,
  errors: string[],
): JsonCanvasEdge | null {
  const rec = asRecord(raw)
  if (!rec) {
    errors.push(`edges[${index}] 必须为对象`)
    return null
  }
  const beforeErrs = errors.length
  const id = typeof rec.id === "string" ? rec.id.trim() : ""
  if (!id) {
    errors.push(`edges[${index}].id 必须为非空字符串`)
  } else if (seenIds.has(id)) {
    errors.push(`edges[${index}].id「${id}」重复`)
  }
  if (typeof rec.fromNode !== "string" || !nodeIds.has(rec.fromNode)) {
    errors.push(`edges[${index}]（「${id}」）fromNode 不存在：${String(rec.fromNode)}`)
  }
  if (typeof rec.toNode !== "string" || !nodeIds.has(rec.toNode)) {
    errors.push(`edges[${index}]（「${id}」）toNode 不存在：${String(rec.toNode)}`)
  }
  if (rec.fromSide !== undefined && (typeof rec.fromSide !== "string" || !VALID_SIDES.has(rec.fromSide))) {
    errors.push(`edges[${index}]（「${id}」）fromSide 非法`)
  }
  if (rec.toSide !== undefined && (typeof rec.toSide !== "string" || !VALID_SIDES.has(rec.toSide))) {
    errors.push(`edges[${index}]（「${id}」）toSide 非法`)
  }
  if (rec.fromEnd !== undefined && (typeof rec.fromEnd !== "string" || !VALID_ENDS.has(rec.fromEnd))) {
    errors.push(`edges[${index}]（「${id}」）fromEnd 非法`)
  }
  if (rec.toEnd !== undefined && (typeof rec.toEnd !== "string" || !VALID_ENDS.has(rec.toEnd))) {
    errors.push(`edges[${index}]（「${id}」）toEnd 非法`)
  }
  if (rec.label !== undefined && typeof rec.label !== "string") {
    errors.push(`edges[${index}]（「${id}」）label 必须为字符串`)
  }
  if (rec.color !== undefined && !isValidColor(rec.color)) {
    errors.push(`edges[${index}]（「${id}」）color 非法`)
  }
  if (errors.length > beforeErrs) return null

  seenIds.add(id)
  return {
    id,
    fromNode: rec.fromNode as string,
    toNode: rec.toNode as string,
    ...(typeof rec.fromSide === "string" ? { fromSide: rec.fromSide as JsonCanvasSide } : {}),
    ...(typeof rec.fromEnd === "string" ? { fromEnd: rec.fromEnd as JsonCanvasEnd } : {}),
    ...(typeof rec.toSide === "string" ? { toSide: rec.toSide as JsonCanvasSide } : {}),
    ...(typeof rec.toEnd === "string" ? { toEnd: rec.toEnd as JsonCanvasEnd } : {}),
    ...(typeof rec.color === "string" ? { color: rec.color } : {}),
    ...(typeof rec.label === "string" ? { label: rec.label } : {}),
    ...(rec.nikoMeta !== undefined ? { nikoMeta: validateEdgeMeta(rec.nikoMeta) } : {}),
  }
}

/** 严格解析并校验 JSON Canvas 1.0 文档（支持字符串或已解析对象）。 */
export function parseJsonCanvas(raw: string | unknown): JsonCanvasParseResult {
  let parsed: unknown = raw
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw)
    } catch (err) {
      return { ok: false, errors: [`JSON 解析失败：${err instanceof Error ? err.message : String(err)}`] }
    }
  }
  const root = asRecord(parsed)
  if (!root) {
    return { ok: false, errors: ["JSON Canvas 顶层必须为对象"] }
  }
  const errors: string[] = []
  if (root.nodes !== undefined && !Array.isArray(root.nodes)) {
    errors.push("nodes 字段必须为数组")
  }
  if (root.edges !== undefined && !Array.isArray(root.edges)) {
    errors.push("edges 字段必须为数组")
  }
  if (root.groups !== undefined && !Array.isArray(root.groups)) {
    errors.push("groups 字段必须为数组")
  }
  if (errors.length > 0) return { ok: false, errors }

  const seenNodeIds = new Set<string>()
  const nodes: JsonCanvasNode[] = []
  for (const [i, item] of (Array.isArray(root.nodes) ? root.nodes : []).entries()) {
    const valid = validateCanvasNode(item, i, seenNodeIds, errors)
    if (valid) nodes.push(valid)
  }

  const groupsById = new Map<string, JsonCanvasGroupNode>()
  for (const n of nodes) {
    if (n.type === "group") groupsById.set(n.id, n)
  }
  if (Array.isArray(root.groups)) {
    const seenGroupIds = new Set<string>()
    for (const [i, g] of root.groups.entries()) {
      const rec = asRecord(g)
      const gid = typeof rec?.id === "string" ? rec.id.trim() : ""
      if (gid && groupsById.has(gid)) {
        seenGroupIds.add(gid)
        continue
      }
      const validGroup = validateCanvasNode(g, i, seenGroupIds, errors, true)
      if (validGroup && validGroup.type === "group") {
        groupsById.set(validGroup.id, validGroup)
        if (!seenNodeIds.has(validGroup.id)) {
          seenNodeIds.add(validGroup.id)
          nodes.push(validGroup)
        }
      }
    }
  }

  const seenEdgeIds = new Set<string>()
  const edges: JsonCanvasEdge[] = []
  for (const [i, item] of (Array.isArray(root.edges) ? root.edges : []).entries()) {
    const valid = validateCanvasEdge(item, i, seenEdgeIds, seenNodeIds, errors)
    if (valid) edges.push(valid)
  }

  if (errors.length > 0) return { ok: false, errors }
  const groups = [...groupsById.values()]
  return { ok: true, canvas: { nodes, edges, groups }, groups }
}

/** 序列化 JSON Canvas 1.0 文档为带缩进的 UTF-8 JSON 字符串。 */
export function serializeJsonCanvas(doc: JsonCanvasDocument): string {
  return `${JSON.stringify(doc, null, 2)}\n`
}

function inferEdgeSides(
  from: Pick<JsonCanvasNodeBase, "x" | "y" | "width" | "height"> | undefined,
  to: Pick<JsonCanvasNodeBase, "x" | "y" | "width" | "height"> | undefined,
): { fromSide: JsonCanvasSide; toSide: JsonCanvasSide } {
  if (!from || !to) return { fromSide: "right", toSide: "left" }
  const dx = to.x + to.width / 2 - (from.x + from.width / 2)
  const dy = to.y + to.height / 2 - (from.y + from.height / 2)
  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx >= 0 ? { fromSide: "right", toSide: "left" } : { fromSide: "left", toSide: "right" }
  }
  return dy >= 0 ? { fromSide: "bottom", toSide: "top" } : { fromSide: "top", toSide: "bottom" }
}

function toRelativeCanvasFile(rawPath: string, projectPath?: string): string {
  const norm = rawPath.replace(/\\/g, "/")
  if (!projectPath) return norm
  const normProj = projectPath.replace(/\\/g, "/").replace(/\/+$/, "")
  if (norm.startsWith(`${normProj}/`)) return norm.slice(normProj.length + 1)
  return norm
}

function buildCommunityGroupNodes(
  positioned: Array<{ node: GraphNode; x: number; y: number; width: number; height: number }>,
  communities: readonly CommunityInfo[] | undefined,
  usedIds: Set<string>,
): JsonCanvasGroupNode[] {
  const byComm = new Map<number, typeof positioned>()
  for (const entry of positioned) {
    const list = byComm.get(entry.node.community) ?? []
    list.push(entry)
    byComm.set(entry.node.community, list)
  }
  const commMeta = new Map((communities ?? []).map((c) => [c.id, c]))
  const groups: JsonCanvasGroupNode[] = []
  for (const [commId, members] of [...byComm.entries()].sort((a, b) => a[0] - b[0])) {
    let gid = `group:community-${commId}`
    while (usedIds.has(gid)) gid = `${gid}-grp`
    usedIds.add(gid)
    const pad = 36
    const minX = Math.min(...members.map((m) => m.x)) - pad
    const minY = Math.min(...members.map((m) => m.y)) - pad - 24
    const maxX = Math.max(...members.map((m) => m.x + m.width)) + pad
    const maxY = Math.max(...members.map((m) => m.y + m.height)) + pad
    const info = commMeta.get(commId)
    const label = info?.topNodes.length
      ? `群落 ${commId} (${info.topNodes.slice(0, 2).join(" / ")})`
      : `群落 ${commId}`
    groups.push({
      id: gid,
      type: "group",
      x: minX,
      y: minY,
      width: maxX - minX,
      height: maxY - minY,
      label,
      color: String((commId % 6) + 1),
    })
  }
  return groups
}

/** 将 GraphNode[] / GraphEdge[] 无损导出为符合 JSON Canvas 1.0 规范的文档。 */
export function graphToJsonCanvas(
  nodes: readonly GraphNode[],
  edges: readonly GraphEdge[],
  options: GraphToJsonCanvasOptions = {},
): JsonCanvasDocument {
  const cols = Math.max(1, Math.ceil(Math.sqrt(Math.max(1, nodes.length))))
  const cardW = 240
  const cardH = 96
  const gapX = 80
  const gapY = 72
  const sorted = [...nodes].sort((a, b) => a.community - b.community || a.id.localeCompare(b.id))
  const usedIds = new Set(nodes.map((n) => n.id))

  const positioned = sorted.map((node, index) => {
    const col = index % cols
    const row = Math.floor(index / cols)
    return {
      node,
      x: col * (cardW + gapX),
      y: row * (cardH + gapY),
      width: cardW,
      height: cardH,
    }
  })

  const groupNodes = buildCommunityGroupNodes(positioned, options.communities, usedIds)
  const canvasNodes: JsonCanvasNode[] = [...groupNodes]
  const nodePosById = new Map<string, JsonCanvasNodeBase>()

  for (const { node, x, y, width, height } of positioned) {
    const color = TYPE_TO_CANVAS_COLOR[node.type]
    const nikoMeta: JsonCanvasNodeMeta = {
      label: node.label,
      nodeType: node.type,
      rawPath: node.path,
      linkCount: node.linkCount,
      community: node.community,
      ...(node.sources ? { sources: [...node.sources] } : {}),
    }
    const base: JsonCanvasNodeBase = {
      id: node.id,
      type: "text",
      x,
      y,
      width,
      height,
      ...(color ? { color } : {}),
      nikoMeta,
    }
    let item: JsonCanvasNode
    if (/^https?:\/\//i.test(node.path)) {
      item = { ...base, type: "link", url: node.path }
    } else if (node.path.trim()) {
      item = { ...base, type: "file", file: toRelativeCanvasFile(node.path, options.projectPath) }
    } else {
      item = { ...base, type: "text", text: node.label || node.id }
    }
    nodePosById.set(item.id, item)
    canvasNodes.push(item)
  }

  const seenEdgeIds = new Set<string>()
  const canvasEdges: JsonCanvasEdge[] = []
  for (const [idx, edge] of edges.entries()) {
    if (!nodePosById.has(edge.source) || !nodePosById.has(edge.target)) continue
    let eid = `edge:${edge.source}->${edge.target}:${idx}`
    while (seenEdgeIds.has(eid)) eid = `${eid}_`
    seenEdgeIds.add(eid)
    const sides = inferEdgeSides(nodePosById.get(edge.source), nodePosById.get(edge.target))
    canvasEdges.push({
      id: eid,
      fromNode: edge.source,
      fromSide: sides.fromSide,
      fromEnd: "none",
      toNode: edge.target,
      toSide: sides.toSide,
      toEnd: "arrow",
      ...(edge.relation ? { label: edge.relation } : {}),
      nikoMeta: {
        weight: edge.weight,
        ...(edge.relation !== undefined ? { relation: edge.relation } : {}),
        ...(edge.confidence !== undefined ? { confidence: edge.confidence } : {}),
        ...(edge.sources ? { sources: [...edge.sources] } : {}),
      },
    })
  }

  return { nodes: canvasNodes, edges: canvasEdges, groups: groupNodes }
}

function inferLabelAndPathFromCanvasNode(node: Exclude<JsonCanvasNode, JsonCanvasGroupNode>): {
  label: string
  path: string
  type: string
} {
  const colorType = node.color ? CANVAS_COLOR_TO_TYPE[node.color] : undefined
  if (node.type === "file") {
    const fileName = node.file.split(/[/\\]/).pop() ?? node.file
    const fallbackLabel = fileName.replace(/\.md$/i, "") || node.id
    const norm = node.file.replace(/\\/g, "/").toLowerCase()
    const pathType = norm.includes("/chapters/")
      ? "chapter"
      : norm.includes("/outlines/")
        ? "outline"
        : norm.includes("/characters/")
          ? "character"
          : norm.includes("/locations/")
            ? "location"
            : norm.includes("/events/")
              ? "event"
              : "entity"
    return {
      label: node.nikoMeta?.label ?? fallbackLabel,
      path: node.nikoMeta?.rawPath ?? node.file,
      type: node.nikoMeta?.nodeType ?? colorType ?? pathType,
    }
  }
  if (node.type === "link") {
    return {
      label: node.nikoMeta?.label ?? node.url,
      path: node.nikoMeta?.rawPath ?? node.url,
      type: node.nikoMeta?.nodeType ?? colorType ?? "source",
    }
  }
  const firstLine = node.text.split(/\r?\n/).map((l) => l.trim().replace(/^#+\s*/, "")).find(Boolean) ?? node.id
  return {
    label: node.nikoMeta?.label ?? firstLine.slice(0, 80),
    path: node.nikoMeta?.rawPath ?? "",
    type: node.nikoMeta?.nodeType ?? colorType ?? "concept",
  }
}

function resolveGroupMembership(
  node: JsonCanvasNodeBase,
  groups: readonly JsonCanvasGroupNode[],
): number {
  const cx = node.x + node.width / 2
  const cy = node.y + node.height / 2
  for (const [idx, g] of groups.entries()) {
    if (cx >= g.x && cx <= g.x + g.width && cy >= g.y && cy <= g.y + g.height) {
      return idx
    }
  }
  return 0
}

/** 将已校验 JSON Canvas 文档还原为 GraphNode[] / GraphEdge[]（兼容外部 `.canvas`）。 */
export function jsonCanvasToGraph(canvas: JsonCanvasDocument): {
  nodes: GraphNode[]
  edges: GraphEdge[]
  groups: JsonCanvasGroupNode[]
} {
  const groups: JsonCanvasGroupNode[] = [
    ...canvas.nodes.filter((n): n is JsonCanvasGroupNode => n.type === "group"),
  ]
  const seenGroupIds = new Set(groups.map((g) => g.id))
  for (const g of canvas.groups ?? []) {
    if (!seenGroupIds.has(g.id)) {
      seenGroupIds.add(g.id)
      groups.push(g)
    }
  }

  const entityNodes = canvas.nodes.filter(
    (n): n is Exclude<JsonCanvasNode, JsonCanvasGroupNode> => n.type !== "group",
  )
  const entityIds = new Set(entityNodes.map((n) => n.id))

  const edges: GraphEdge[] = []
  const degree = new Map<string, number>()
  for (const edge of canvas.edges) {
    if (!entityIds.has(edge.fromNode) || !entityIds.has(edge.toNode)) continue
    degree.set(edge.fromNode, (degree.get(edge.fromNode) ?? 0) + 1)
    degree.set(edge.toNode, (degree.get(edge.toNode) ?? 0) + 1)
    edges.push({
      source: edge.fromNode,
      target: edge.toNode,
      weight: edge.nikoMeta?.weight ?? 1,
      ...(edge.nikoMeta?.relation !== undefined
        ? { relation: edge.nikoMeta.relation }
        : edge.label
          ? { relation: edge.label }
          : {}),
      ...(edge.nikoMeta?.confidence !== undefined ? { confidence: edge.nikoMeta.confidence } : {}),
      ...(edge.nikoMeta?.sources ? { sources: [...edge.nikoMeta.sources] } : {}),
    })
  }

  const nodes: GraphNode[] = entityNodes.map((node) => {
    const inferred = inferLabelAndPathFromCanvasNode(node)
    return {
      id: node.id,
      label: inferred.label,
      type: inferred.type,
      path: inferred.path,
      linkCount: node.nikoMeta?.linkCount ?? degree.get(node.id) ?? 0,
      community: node.nikoMeta?.community ?? resolveGroupMembership(node, groups),
      ...(node.nikoMeta?.sources ? { sources: [...node.nikoMeta.sources] } : {}),
    }
  })

  return { nodes, edges, groups }
}

/** 预览并合并 `.canvas` 导入差异（非破坏性，供确认前预览）。 */
export function previewJsonCanvasImport(
  existingNodes: readonly GraphNode[],
  existingEdges: readonly GraphEdge[],
  canvas: JsonCanvasDocument,
): JsonCanvasImportPreview {
  const imported = jsonCanvasToGraph(canvas)
  const existingById = new Map(existingNodes.map((n) => [n.id, n]))
  const addedNodes: GraphNode[] = []
  const updatedNodes: GraphNode[] = []
  let unchangedNodeCount = 0

  const mergedById = new Map(existingNodes.map((n) => [n.id, n]))
  for (const imp of imported.nodes) {
    const cur = existingById.get(imp.id)
    if (!cur) {
      addedNodes.push(imp)
      mergedById.set(imp.id, imp)
      continue
    }
    const changed =
      cur.label !== imp.label ||
      cur.type !== imp.type ||
      cur.path !== imp.path ||
      cur.community !== imp.community
    if (changed) {
      const merged: GraphNode = {
        ...cur,
        label: imp.label || cur.label,
        type: imp.type || cur.type,
        path: imp.path || cur.path,
        community: imp.community,
        ...(imp.sources ? { sources: imp.sources } : {}),
      }
      updatedNodes.push(merged)
      mergedById.set(imp.id, merged)
    } else {
      unchangedNodeCount += 1
    }
  }

  const edgeKey = (e: GraphEdge) => `${e.source}->${e.target}::${e.relation ?? ""}`
  const existingEdgeKeys = new Set(existingEdges.map(edgeKey))
  const addedEdges: GraphEdge[] = []
  let skippedEdgeCount = 0
  for (const edge of imported.edges) {
    const key = edgeKey(edge)
    if (existingEdgeKeys.has(key)) {
      skippedEdgeCount += 1
      continue
    }
    existingEdgeKeys.add(key)
    addedEdges.push(edge)
  }

  return {
    addedNodes,
    updatedNodes,
    unchangedNodeCount,
    addedEdges,
    skippedEdgeCount,
    groups: imported.groups,
    mergedNodes: [...mergedById.values()],
    mergedEdges: [...existingEdges, ...addedEdges],
  }
}

