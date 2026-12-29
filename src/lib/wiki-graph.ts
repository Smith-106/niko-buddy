import { readFile, listDirectory } from "@/commands/fs"
import { parseFrontmatter, type FrontmatterValue } from "./frontmatter"
import { getOptionalWikiState } from "@/lib/novel/host-port"
import type { FileNode } from "@/types/wiki"
import { buildRetrievalGraph, calculateRelevance } from "./graph-relevance"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { NOVEL_NODE_TYPE_LABELS, NOVEL_RELATION_LABELS } from "@/lib/novel/kernel"
import { UndirectedGraph } from "graphology"
import louvain from "graphology-communities-louvain"

export interface GraphNode {
  id: string
  label: string
  type: string
  path: string
  linkCount: number // inbound + outbound
  community: number // community id from Louvain detection
  sources?: string[]
}

export interface GraphEdge {
  source: string
  target: string
  weight: number // relevance score between source and target
  relation?: string
  confidence?: number
  sources?: string[]
}

export interface CommunityInfo {
  id: number
  nodeCount: number
  cohesion: number // intra-community edge density
  topNodes: string[] // top nodes by linkCount (labels)
}

function countIntraCommunityEdges(
  edges: readonly GraphEdge[],
  assignments: ReadonlyMap<string, number>,
): Map<number, number> {
  const intraEdgeCounts = new Map<number, number>()
  const seenUndirected = new Set<string>()
  for (const edge of edges) {
    if (edge.source === edge.target) continue
    const commA = assignments.get(edge.source)
    const commB = assignments.get(edge.target)
    if (commA === undefined || commA !== commB) continue
    const pairKey = edge.source < edge.target
      ? `${edge.source}:::${edge.target}`
      : `${edge.target}:::${edge.source}`
    if (seenUndirected.has(pairKey)) continue
    seenUndirected.add(pairKey)
    intraEdgeCounts.set(commA, (intraEdgeCounts.get(commA) ?? 0) + 1)
  }
  return intraEdgeCounts
}

/** Run Louvain community detection and compute cohesion per community */
function detectCommunities(
  nodes: { id: string; label: string; linkCount: number }[],
  edges: GraphEdge[],
): { assignments: Map<string, number>; communities: CommunityInfo[] } {
  if (nodes.length === 0) {
    return { assignments: new Map(), communities: [] }
  }

  const g = new UndirectedGraph()
  for (const node of nodes) {
    g.addNode(node.id)
  }
  for (const edge of edges) {
    /* v8 ignore next -- defensive guard: skip dangling edges referencing absent graph nodes */
    if (g.hasNode(edge.source) && g.hasNode(edge.target)) {
      const key = `${edge.source}->${edge.target}`
      if (!g.hasEdge(key) && !g.hasEdge(`${edge.target}->${edge.source}`)) {
        g.addEdgeWithKey(key, edge.source, edge.target, { weight: edge.weight })
      }
    }
  }

  // Run Louvain — returns { nodeId: communityId }
  const communityMap: Record<string, number> = louvain(g, { resolution: 1 })
  const assignments = new Map(Object.entries(communityMap).map(([k, v]) => [k, v as number]))

  // Group nodes by community
  const groups = new Map<number, string[]>()
  for (const [nodeId, commId] of assignments) {
    const list = groups.get(commId) ?? []
    list.push(nodeId)
    groups.set(commId, list)
  }

  // O(E) single-pass intra-community edge counting (undirected deduplicated)
  const intraEdgeCounts = countIntraCommunityEdges(edges, assignments)

  // Build label + linkCount lookup
  const nodeInfo = new Map(nodes.map((n) => [n.id, { label: n.label, linkCount: n.linkCount }]))

  // Compute per-community info
  const communities: CommunityInfo[] = []
  for (const [commId, memberIds] of groups) {
    const n = memberIds.length
    // Cohesion = actual intra-community edges / possible edges
    const intraEdges = intraEdgeCounts.get(commId) ?? 0
    const possibleEdges = n > 1 ? (n * (n - 1)) / 2 : 1
    const cohesion = intraEdges / possibleEdges

    // Top nodes by linkCount
    const sorted = [...memberIds].sort(
      (a, b) => (nodeInfo.get(b)?.linkCount ?? 0) - (nodeInfo.get(a)?.linkCount ?? 0),
    )
    const topNodes = sorted.slice(0, 5).map((id) => nodeInfo.get(id)!.label)

    communities.push({ id: commId, nodeCount: n, cohesion, topNodes })
  }

  // Sort by nodeCount descending
  communities.sort((a, b) => b.nodeCount - a.nodeCount)

  // Re-number community IDs sequentially (0, 1, 2, ...)
  const idRemap = new Map<number, number>()
  communities.forEach((c, idx) => {
    idRemap.set(c.id, idx)
    c.id = idx
  })
  for (const [nodeId, oldId] of assignments) {
    assignments.set(nodeId, idRemap.get(oldId)!)
  }

  return { assignments, communities }
}

const WIKILINK_REGEX = /\[\[([^\]|]+?)(?:\|[^\]]+?)?\]\]/g

function flattenMdFiles(nodes: FileNode[]): FileNode[] {
  const files: FileNode[] = []
  for (const node of nodes) {
    if (node.is_dir && node.children) {
      files.push(...flattenMdFiles(node.children))
    } else if (!node.is_dir && node.name.endsWith(".md")) {
      files.push(node)
    }
  }
  return files
}

function extractTitle(
  content: string,
  fileName: string,
  parsedFrontmatter?: Record<string, FrontmatterValue> | null,
): string {
  // 收敛 canonical frontmatter（arch-risk W3 补）——title 字段直读 parsed object
  const frontmatter = parsedFrontmatter !== undefined ? parsedFrontmatter : parseFrontmatter(content).frontmatter
  const fmTitle = typeof frontmatter?.title === "string" ? frontmatter.title.trim() : undefined
  if (fmTitle) return fmTitle

  const headingMatch = content.match(/^#\s+(.+)$/m)
  if (headingMatch) return headingMatch[1].trim()

  return fileName.replace(/\.md$/, "").replace(/-/g, " ")
}

function extractType(
  content: string,
  filePath: string,
  parsedFrontmatter?: Record<string, FrontmatterValue> | null,
): string {
  // 收敛 canonical frontmatter（arch-risk W3 补）——type/chapter_number/outline_type
  // 直读 parsed object，不再对 raw YAML 行级 regex。
  const fmObj = parsedFrontmatter !== undefined ? parsedFrontmatter : parseFrontmatter(content).frontmatter
  const fmType = typeof fmObj?.type === "string" ? fmObj.type.trim().toLowerCase() : undefined
  if (fmType) return fmType
  if (fmObj) {
    // chapter_number 可为 number 或可转 number 的字符串（YAML normalize 口径差异）
    const cn = fmObj.chapter_number
    if (typeof cn === "number" || (typeof cn === "string" && cn.trim() !== "" && !Number.isNaN(Number(cn)))) return "chapter"
    if (fmObj.outline_type !== undefined && fmObj.outline_type !== null) return "outline"
  }
  const normalizedPath = filePath.replace(/\\/g, "/").toLowerCase()
  if (normalizedPath.includes("/wiki/chapters/")) return "chapter"
  if (normalizedPath.includes("/wiki/outlines/")) return "outline"
  return "other"
}

const NOVEL_ENTITY_TYPES = new Set<string>(Object.keys(NOVEL_NODE_TYPE_LABELS))

function toStringList(value: FrontmatterValue | undefined): string[] {
  if (value === undefined) return []
  if (Array.isArray(value)) {
    return value.map((item) => item.trim()).filter(Boolean)
  }
  const trimmed = value.trim()
  return trimmed ? [trimmed] : []
}

function extractTags(parsedFrontmatter: Record<string, FrontmatterValue> | null): string[] {
  return toStringList(parsedFrontmatter?.tags)
}

function inferEntityTypeFromPath(filePath: string): string | null {
  const normalizedPath = filePath.replace(/\\/g, "/").toLowerCase()
  if (/\/(?:wiki|qm)\/entities\/characters\//.test(normalizedPath)) return "character"
  if (/\/(?:wiki|qm)\/entities\/locations\//.test(normalizedPath)) return "location"
  if (/\/(?:wiki|qm)\/entities\/(?:organizations|factions)\//.test(normalizedPath)) return "organization"
  if (/\/(?:wiki|qm)\/entities\/items\//.test(normalizedPath)) return "item"
  if (/\/(?:wiki|qm)\/entities\/events\//.test(normalizedPath)) return "event"
  return null
}

function resolveNodeType(
  content: string,
  filePath: string,
  parsedFrontmatter?: Record<string, FrontmatterValue> | null,
): string {
  const fm = parsedFrontmatter !== undefined ? parsedFrontmatter : parseFrontmatter(content).frontmatter
  const type = extractType(content, filePath, fm)
  if (type === "entity") {
    const tags = extractTags(fm)
    const novelTag = tags.find((t) => NOVEL_ENTITY_TYPES.has(t))
    if (novelTag) return novelTag
    const inferred = inferEntityTypeFromPath(filePath)
    if (inferred) return inferred
  }
  if (type === "other") {
    const inferred = inferEntityTypeFromPath(filePath)
    if (inferred) return inferred
  }
  return type
}

function extractWikilinks(content: string): string[] {
  const links: string[] = []
  const regex = new RegExp(WIKILINK_REGEX.source, "g")
  let match: RegExpExecArray | null
  while ((match = regex.exec(content)) !== null) {
    links.push(match[1].trim())
  }
  return links
}

function relationNameToType(name: string): string | undefined {
  const normalized = name.trim()
  for (const [type, label] of Object.entries(NOVEL_RELATION_LABELS)) {
    if (normalized === type || normalized === label) return type
  }
  // 兼容规划期角色卡带括号备注的标准关系标签（如「属于（外门执事）」「合作（秘密）」）；
  // 非标准标签返回 undefined，由 extractWikilinks 以普通双链边保留图谱连通性。
  const stripped = normalized.replace(/[（(][^）)]*[）)]\s*$/, "").trim()
  if (stripped && stripped !== normalized) {
    for (const [type, label] of Object.entries(NOVEL_RELATION_LABELS)) {
      if (stripped === type || stripped === label) return type
    }
  }
  return undefined
}

export function extractRelationLinks(content: string): Array<{ target: string; relation: string }> {
  const links: Array<{ target: string; relation: string }> = []
  const regex = /^\s*-\s*\[\[([^\]|]+?)(?:\|[^\]]+?)?\]\]\s*(?:—|-|:|：)\s*([^\n]+?)\s*$/gm
  let match: RegExpExecArray | null
  while ((match = regex.exec(content)) !== null) {
    const relation = relationNameToType(match[2])
    if (relation) links.push({ target: match[1].trim(), relation })
  }
  return links
}

function stripWikilinkBraces(raw: string): string {
  const match = raw.match(/^\[\[([^\]|]+?)(?:\|[^\]]+?)?\]\]$/)
  return match ? match[1].trim() : raw
}

function extractFrontmatterLinks(
  parsedFrontmatter: Record<string, FrontmatterValue> | null,
  ...fields: string[]
): string[] {
  if (!parsedFrontmatter) return []
  const links: string[] = []
  for (const field of fields) {
    for (const item of toStringList(parsedFrontmatter[field])) {
      links.push(stripWikilinkBraces(item))
    }
  }
  return mergeLinks(links)
}

function extractSnapshotId(
  parsedFrontmatter: Record<string, FrontmatterValue> | null,
  sources: readonly string[],
): string | null {
  if (!parsedFrontmatter) return null
  for (const key of ["snapshot", "snapshot_id", "snapshotId"] as const) {
    const val = parsedFrontmatter[key]
    if (typeof val === "string" && val.trim()) return val.trim()
  }
  const snapshotSource = sources.find((source) => /\.snapshot\.json$/i.test(source))
  return snapshotSource ?? null
}

const WIKI_GRAPH_READ_CONCURRENCY = 16

async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  const limit = Math.max(1, Math.min(concurrency, items.length))
  let cursor = 0
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (true) {
        const idx = cursor++
        if (idx >= items.length) break
        results[idx] = await worker(items[idx], idx)
      }
    }),
  )
  return results
}

const HIDDEN_TYPES = new Set(["query", "index", "directory"])

function isExcludedGraphNode(id: string, node: { type: string; label: string; path: string }): boolean {
  if (HIDDEN_TYPES.has(node.type)) return true
  const normalizedId = id.trim().toLowerCase()
  if (normalizedId === "index" || normalizedId === "索引") return true
  if (node.label.trim() === "索引") return true
  const normalizedPath = node.path.replace(/\\/g, "/").toLowerCase()
  if (normalizedPath.endsWith("/index.md")) return true
  return false
}

function mergeLinks(...groups: string[][]): string[] {
  return Array.from(new Set(groups.flat().map((link) => link.trim()).filter(Boolean)))
}

function fileNameToId(fileName: string): string {
  return fileName.replace(/\.md$/, "")
}

export async function buildWikiGraph(
  projectPath: string,
): Promise<{ nodes: GraphNode[]; edges: GraphEdge[]; communities: CommunityInfo[] }> {
  const wikiRoot = `${normalizePath(projectPath)}/wiki`

  let tree: FileNode[]
  try {
    tree = await listDirectory(wikiRoot)
  } catch (err) {
    logger.warn("wiki-graph", "listDirectory wikiRoot failed, returning empty graph", { wikiRoot, error: toErrorMessage(err) }); return { nodes: [], edges: [], communities: [] }
  }

  const mdFiles = flattenMdFiles(tree)
  if (mdFiles.length === 0) {
    return { nodes: [], edges: [], communities: [] }
  }

  // Build a map of id -> node data
  const nodeMap = new Map<
    string,
    {
      id: string
      label: string
      type: string
      path: string
      links: string[]
      relationLinks: Array<{ target: string; relation: string }>
      aliases: string[]
      sources: string[]
      snapshotId: string | null
    }
  >()

  // 有界并发 IPC 读取（上限 16），保序回填，跳过不可读文件语义不变
  const wikiGraphContents = await runWithConcurrency(
    mdFiles,
    WIKI_GRAPH_READ_CONCURRENCY,
    (file) => readFile(file.path).then(
      (content) => ({ ok: true as const, content }),
      (err) => { logger.warn("wiki-graph", "readFile failed during graph build, skipping", { path: file.path, error: toErrorMessage(err) }); return { ok: false as const, content: "" } },
    ),
  )
  for (let graphIndex = 0; graphIndex < mdFiles.length; graphIndex += 1) {
    const file = mdFiles[graphIndex]
    const read = wikiGraphContents[graphIndex]
    const id = fileNameToId(file.name)
    if (!read.ok) {
      // Skip unreadable files
      continue
    }
    const content = read.content
    const { frontmatter } = parseFrontmatter(content)
    const sources = extractFrontmatterLinks(frontmatter, "sources")

    nodeMap.set(id, {
      id,
      label: extractTitle(content, file.name, frontmatter),
      type: resolveNodeType(content, file.path, frontmatter),
      path: file.path,
      links: mergeLinks(extractWikilinks(content), extractFrontmatterLinks(frontmatter, "related")),
      relationLinks: extractRelationLinks(content),
      aliases: extractFrontmatterLinks(frontmatter, "aliases"),
      sources,
      snapshotId: extractSnapshotId(frontmatter, sources),
    })
  }

  // Filter out query & index/directory hub nodes before Louvain so hub pages
  // do not swallow unrelated entities into a mega-community.
  for (const [id, node] of nodeMap) {
    if (isExcludedGraphNode(id, node)) {
      nodeMap.delete(id)
    }
  }

  // Count link references and assemble deduplicated graph edges
  const { linkCounts, dedupedEdges } = collectWikiGraphEdges(nodeMap)

  // Calculate relevance weights using the retrieval graph
  let retrievalGraph: Awaited<ReturnType<typeof buildRetrievalGraph>> | null = null
  try {
    const dv = getOptionalWikiState()?.dataVersion ?? 0
    retrievalGraph = await buildRetrievalGraph(normalizePath(projectPath), dv)
  } catch (err) {
    logger.warn("wiki-graph", "buildRetrievalGraph failed, defaulting edge weights to 1", { error: toErrorMessage(err) })
  }

  const edges: GraphEdge[] = dedupedEdges.map((e) => {
    let weight = 1
    if (retrievalGraph) {
      const nodeA = retrievalGraph.nodes.get(e.source)
      const nodeB = retrievalGraph.nodes.get(e.target)
      if (nodeA && nodeB) {
        weight = calculateRelevance(nodeA, nodeB, retrievalGraph)
      }
    }
    return { source: e.source, target: e.target, weight, relation: e.relation, confidence: e.confidence, sources: e.sources }
  })

  // Build preliminary nodes for community detection
  const prelimNodes = Array.from(nodeMap.values()).map((n) => ({
    id: n.id,
    label: n.label,
    linkCount: linkCounts.get(n.id) ?? 0,
  }))
  const { assignments, communities } = detectCommunities(prelimNodes, edges)

  const nodes: GraphNode[] = Array.from(nodeMap.values()).map((n) => ({
    id: n.id,
    label: n.label,
    type: n.type,
    path: n.path,
    linkCount: linkCounts.get(n.id) ?? 0,
    community: assignments.get(n.id) ?? 0,
    sources: n.sources,
  }))

  return { nodes, edges, communities }
}

type WikiGraphNodeRecord = {
  id: string
  label: string
  type: string
  path: string
  links: string[]
  relationLinks: Array<{ target: string; relation: string }>
  aliases: string[]
  sources: string[]
  snapshotId: string | null
}

function recordWikiEdge(
  edge: GraphEdge,
  rawEdges: GraphEdge[],
  linkCounts: Map<string, number>,
): void {
  rawEdges.push(edge)
  linkCounts.set(edge.source, (linkCounts.get(edge.source) ?? 0) + 1)
  linkCounts.set(edge.target, (linkCounts.get(edge.target) ?? 0) + 1)
}

interface TargetResolverIndex {
  directIds: ReadonlySet<string>
  byLowerId: Map<string, string>
  byNormalizedId: Map<string, string>
  byLowerLabel: Map<string, string>
  byLowerAlias: Map<string, string>
  byNormalizedAlias: Map<string, string>
}

function buildTargetResolverIndex(nodeMap: Map<string, WikiGraphNodeRecord>): TargetResolverIndex {
  const directIds = new Set<string>()
  const byLowerId = new Map<string, string>()
  const byNormalizedId = new Map<string, string>()
  const byLowerLabel = new Map<string, string>()
  const byLowerAlias = new Map<string, string>()
  const byNormalizedAlias = new Map<string, string>()

  for (const [id, node] of nodeMap) {
    directIds.add(id)
    const lowerId = id.toLowerCase()
    const normalizedId = lowerId.replace(/\s+/g, "-")
    if (!byLowerId.has(lowerId)) byLowerId.set(lowerId, id)
    if (!byNormalizedId.has(normalizedId)) byNormalizedId.set(normalizedId, id)
    if (node.label) {
      const lowerLabel = node.label.toLowerCase()
      if (!byLowerLabel.has(lowerLabel)) byLowerLabel.set(lowerLabel, id)
    }
    for (const alias of node.aliases) {
      const lowerAlias = alias.toLowerCase()
      const normalizedAlias = lowerAlias.replace(/\s+/g, "-")
      if (!byLowerAlias.has(lowerAlias)) byLowerAlias.set(lowerAlias, id)
      if (!byNormalizedAlias.has(normalizedAlias)) byNormalizedAlias.set(normalizedAlias, id)
    }
  }

  return { directIds, byLowerId, byNormalizedId, byLowerLabel, byLowerAlias, byNormalizedAlias }
}

function appendDirectWikiNodeEdges(
  sourceId: string,
  nodeData: WikiGraphNodeRecord,
  resolverIndex: TargetResolverIndex,
  rawEdges: GraphEdge[],
  linkCounts: Map<string, number>,
): void {
  const relationTargets = new Set<string>()
  for (const link of nodeData.relationLinks) {
    relationTargets.add(link.target)
    const targetId = resolveTarget(link.target, resolverIndex)
    if (targetId === null || targetId === sourceId) continue
    recordWikiEdge(
      { source: sourceId, target: targetId, weight: 1, relation: link.relation, sources: nodeData.sources },
      rawEdges,
      linkCounts,
    )
  }
  for (const targetRaw of nodeData.links) {
    if (relationTargets.has(targetRaw)) continue
    const targetId = resolveTarget(targetRaw, resolverIndex)
    if (targetId === null || targetId === sourceId) continue
    recordWikiEdge(
      { source: sourceId, target: targetId, weight: 1, sources: nodeData.sources },
      rawEdges,
      linkCounts,
    )
  }
}

function appendSnapshotFallbackEdges(
  nodeMap: Map<string, WikiGraphNodeRecord>,
  rawEdges: GraphEdge[],
  linkCounts: Map<string, number>,
): void {
  // O(V) 预索引 snapshotId -> chapterIds，避免 O(V^2) 全表过滤
  const chaptersBySnapshot = new Map<string, string[]>()
  for (const node of nodeMap.values()) {
    if (node.type !== "chapter" || !node.snapshotId) continue
    const bucket = chaptersBySnapshot.get(node.snapshotId) ?? []
    bucket.push(node.id)
    chaptersBySnapshot.set(node.snapshotId, bucket)
  }
  if (chaptersBySnapshot.size === 0) return

  for (const [sourceId, nodeData] of nodeMap) {
    if (!NOVEL_ENTITY_TYPES.has(nodeData.type) || !nodeData.snapshotId || (linkCounts.get(sourceId) ?? 0) > 0) continue
    const chapterIds = chaptersBySnapshot.get(nodeData.snapshotId)
    if (!chapterIds) continue
    for (const targetId of chapterIds) {
      if (targetId === sourceId) continue
      recordWikiEdge(
        { source: sourceId, target: targetId, weight: 0.5, relation: "APPEARS_IN", confidence: 0.5, sources: nodeData.sources },
        rawEdges,
        linkCounts,
      )
    }
  }
}

function dedupeRawWikiEdges(rawEdges: readonly GraphEdge[]): GraphEdge[] {
  const seenEdges = new Set<string>()
  const dedupedEdges: GraphEdge[] = []
  for (const edge of rawEdges) {
    const key = `${edge.source}:::${edge.target}:::${edge.relation ?? ""}`
    if (!seenEdges.has(key)) {
      seenEdges.add(key)
      dedupedEdges.push(edge)
    }
  }
  return dedupedEdges
}

function collectWikiGraphEdges(
  nodeMap: Map<string, WikiGraphNodeRecord>,
): { linkCounts: Map<string, number>; dedupedEdges: GraphEdge[] } {
  const linkCounts = new Map<string, number>()
  for (const [id] of nodeMap) {
    linkCounts.set(id, 0)
  }
  const resolverIndex = buildTargetResolverIndex(nodeMap)
  const rawEdges: GraphEdge[] = []
  for (const [sourceId, nodeData] of nodeMap) {
    appendDirectWikiNodeEdges(sourceId, nodeData, resolverIndex, rawEdges, linkCounts)
  }
  appendSnapshotFallbackEdges(nodeMap, rawEdges, linkCounts)
  return { linkCounts, dedupedEdges: dedupeRawWikiEdges(rawEdges) }
}

/**
 * P0-2 边计数对齐：与 GraphLoader 导入口径一致的去重（纯函数）。
 * 丢弃任一端点不在节点集中的边；同键/反向键只保留首见（sigma 单图无平行边）。
 * 返回的即实际会被 sigma 渲染的边列表——侧栏统计与 GraphLoader 共用此口径，
 * 保证“去重计数 == 实际渲染数”。自环（source == target）按导入语义保留。
 */
export function dedupeImportEdges(nodeIds: Set<string>, edges: GraphEdge[]): GraphEdge[] {
  const seen = new Set<string>()
  const out: GraphEdge[] = []
  for (const edge of edges) {
    if (!nodeIds.has(edge.source) || !nodeIds.has(edge.target)) continue
    const forward = `${edge.source}->${edge.target}`
    const backward = `${edge.target}->${edge.source}`
    if (seen.has(forward) || seen.has(backward)) continue
    seen.add(forward)
    out.push(edge)
  }
  return out
}

function resolveTarget(
  raw: string,
  index: TargetResolverIndex,
): string | null {
  if (index.directIds.has(raw)) return raw
  const lower = raw.toLowerCase()
  const normalized = lower.replace(/\s+/g, "-")
  return (
    index.byLowerId.get(lower)
    ?? index.byLowerId.get(normalized)
    ?? index.byNormalizedId.get(normalized)
    ?? index.byLowerLabel.get(lower)
    ?? index.byLowerAlias.get(lower)
    ?? index.byNormalizedAlias.get(normalized)
    ?? null
  )
}
