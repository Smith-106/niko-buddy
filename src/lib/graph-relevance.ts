/**
 * @license MIT © Niko Buddy
 *
 * Retrieval graph — builds an in-memory graph from wiki pages and
 * computes relevance scores for context retrieval.
 */
import { readFile, listDirectory } from "@/commands/fs"
import type { FileNode } from "@/types/wiki"
import { normalizePath } from "@/lib/path-utils"
import { parseFrontmatter as parseFrontmatterCanonical } from "@/lib/frontmatter"
import { NOVEL_RELATION_LABELS } from "@/lib/novel/kernel"
import { logger, toErrorMessage } from "@/lib/utils"

// ── Types ──────────────────────────────────────────────────────────

/** Typed outgoing edge with relation label. */
export interface RelationEdge {
  readonly target: string
  readonly relation: string
}

export interface RetrievalNode {
  readonly id: string
  readonly title: string
  readonly type: string
  readonly path: string
  readonly sources: readonly string[]
  readonly outLinks: ReadonlySet<string>
  readonly inLinks: ReadonlySet<string>
  readonly relationEdges: readonly RelationEdge[]
}

export interface RetrievalGraph {
  readonly nodes: ReadonlyMap<string, RetrievalNode>
  readonly dataVersion: number
}

// ── Constants ──────────────────────────────────────────────────────

const WIKILINK_RE = /\[\[([^\]|]+?)(?:\|[^\]]+?)?\]\]/g

const W = {
  directLink: 3.0,
  sourceOverlap: 4.0,
  commonNeighbor: 1.5,
  typeAffinity: 1.0,
  relationTypeMatch: 1.5,
} as const

const TYPE_AFFINITY: Record<string, Record<string, number>> = {
  entity:    { concept: 1.2, entity: 0.8, source: 1.0, synthesis: 1.0, query: 0.8 },
  concept:   { entity: 1.2, concept: 0.8, source: 1.0, synthesis: 1.2, query: 1.0 },
  source:    { entity: 1.0, concept: 1.0, source: 0.5, query: 0.8, synthesis: 1.0 },
  query:     { concept: 1.0, entity: 0.8, synthesis: 1.0, source: 0.8, query: 0.5 },
  synthesis: { concept: 1.2, entity: 1.0, source: 1.0, query: 1.0, synthesis: 0.8 },
}

const RELATION_WEIGHT: Record<string, number> = {
  ENEMY_OF: 1.5, ALLY_OF: 1.5, BELONGS_TO: 1.3, HAS_ITEM: 1.0,
  KNOWS: 0.8, DOES_NOT_KNOW: 0.5, SUSPECTS: 1.2, HIDES_FROM: 1.2,
  CAUSES: 1.0, REVEALS: 1.0, AFFECTS: 0.8,
  APPEARS_IN: 0.5, HAPPENS_IN: 0.5, LOCATED_AT: 0.6,
  ADVANCES_FORESHADOWING: 1.2, RESOLVES_FORESHADOWING: 1.2, CREATES_FORESHADOWING: 1.2,
}

// ── Cache ──────────────────────────────────────────────────────────

const MAX_GRAPH_CACHE_ENTRIES = 8
const GRAPH_READ_CONCURRENCY = 16
const AUTO_GRAPH_NO_MTIME_TTL_MS = 5_000
const graphCache = new Map<string, Promise<RetrievalGraph>>()

interface AutoGraphCacheEntry {
  fingerprint: string
  hasMtime: boolean
  builtAt: number
  graph: RetrievalGraph
}

const autoGraphCache = new Map<string, AutoGraphCacheEntry>()
const autoGraphInFlight = new Map<string, Promise<RetrievalGraph>>()
const autoVersionSeq = new Map<string, number>()

const RELATION_NAME_TO_TYPE = new Map<string, string>()
for (const [type, label] of Object.entries(NOVEL_RELATION_LABELS)) {
  RELATION_NAME_TO_TYPE.set(type, type)
  RELATION_NAME_TO_TYPE.set(label, type)
}

// ── Helpers ────────────────────────────────────────────────────────

function flattenMd(nodes: readonly FileNode[]): FileNode[] {
  const out: FileNode[] = []
  for (const n of nodes) {
    if (n.is_dir && n.children) out.push(...flattenMd(n.children))
    else if (!n.is_dir && n.name.endsWith(".md")) out.push(n)
  }
  return out
}

function stemId(fileName: string): string {
  return fileName.replace(/\.md$/, "")
}

// 收敛到 canonical YAML frontmatter 解析（含 wikilink 修复/容错），
// 原私有 regex 实现保留为 LLM 坏格式（如 inline array 含空项）的容错回退。
function parseFrontmatter(content: string): { title: string; type: string; sources: string[]; isHistorical: boolean } {
  const { frontmatter } = parseFrontmatterCanonical(content)
  const fm = frontmatter ?? {}
  const asStr = (v: unknown): string => (Array.isArray(v) ? String(v[0] ?? "") : String(v ?? "")).trim()

  // canonical YAML 严格解析 sources；对非法 inline array（空项/未引号）回退 regex 容错。
  let sources: string[] = Array.isArray(fm["sources"])
    ? fm["sources"].map((x) => String(x).trim()).filter(Boolean)
    : []
  if (sources.length === 0) {
    const fmMatch = content.match(/^---\n([\s\S]*?)\n---/)
    const rawFm = fmMatch ? fmMatch[1] : ""
    const blockMatch = rawFm.match(/^sources:\s*\n((?:\s+-\s+.+\n?)*)/m)
    if (blockMatch) {
      for (const line of blockMatch[1].split("\n")) {
        const m = line.match(/^\s+-\s+["']?(.+?)["']?\s*$/)
        if (m) sources.push(m[1])
      }
    } else {
      const inlineMatch = rawFm.match(/^sources:\s*\[([^\]]*)\]/m)
      if (inlineMatch) {
        for (const item of inlineMatch[1].split(",")) {
          const trimmed = item.trim().replace(/^["']|["']$/g, "")
          if (trimmed) sources.push(trimmed)
        }
      }
    }
  }

  let title = asStr(fm["title"])
  if (!title) {
    const heading = content.match(/^#\s+(.+)$/m)
    title = heading?.[1]?.trim() ?? ""
  }

  return {
    title,
    type: asStr(fm["type"]).toLowerCase() || "other",
    sources,
    isHistorical: asStr(fm["is_historical"]).toLowerCase() === "true",
  }
}

function extractWikilinks(content: string): string[] {
  const links: string[] = []
  const re = new RegExp(WIKILINK_RE.source, "g")
  let m: RegExpExecArray | null
  while ((m = re.exec(content)) !== null) links.push(m[1].trim())
  return links
}

function relationNameToType(name: string): string | undefined {
  return RELATION_NAME_TO_TYPE.get(name.trim())
}

function extractRelationLinks(content: string): Array<{ target: string; relation: string }> {
  const links: Array<{ target: string; relation: string }> = []
  const re = /^\s*-\s*\[\[([^\]|]+?)(?:\|[^\]]+?)?\]\]\s*(?:—|-|:|：)\s*([^\n]+?)\s*$/gm
  let m: RegExpExecArray | null
  while ((m = re.exec(content)) !== null) {
    const rel = relationNameToType(m[2])
    if (rel) links.push({ target: m[1].trim(), relation: rel })
  }
  return links
}

// 与 wiki-graph.extractTitle 同序:frontmatter title → # Heading → 文件名(空格化)。
// 缺 heading 兜底时 CJK 项目标题恒为文件名 slug,上游标题匹配永远落空。
function resolveNodeTitle(content: string, fileName: string, fmTitle: string): string {
  if (fmTitle.trim()) return fmTitle.trim()
  const headingMatch = content.match(/^#\s+(.+)$/m)
  /* v8 ignore next -- 台账 graph-relevance.ts L161：调用方 parseFrontmatter（L115-118）已用同一正则 /^#\s+(.+)$/m 在同一 content 上预算过标题，H1 存在时 fm.title 必非空、L159 已早退；无 H1 时 headingMatch 必为 null。故该分支不可达 */
  if (headingMatch) return headingMatch[1].trim()
  return fileName.replace(/\.md$/, "").replace(/-/g, " ")
}

interface TargetLookup {
  readonly nodeIds: ReadonlySet<string>
  readonly idByNorm: ReadonlyMap<string, string>
  readonly titleByNorm: ReadonlyMap<string, string>
}

function normalizeLookupKey(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, "-")
}

function buildTargetLookup(
  rawNodes: ReadonlyArray<{ id: string; title: string }>,
): TargetLookup {
  const nodeIds = new Set<string>()
  const idByNorm = new Map<string, string>()
  const titleByNorm = new Map<string, string>()
  for (const n of rawNodes) {
    nodeIds.add(n.id)
    const idNorm = n.id.toLowerCase().replace(/\s+/g, "-")
    if (!idByNorm.has(idNorm)) idByNorm.set(idNorm, n.id)
    const titleNorm = normalizeLookupKey(n.title)
    if (titleNorm && !titleByNorm.has(titleNorm)) titleByNorm.set(titleNorm, n.id)
  }
  return { nodeIds, idByNorm, titleByNorm }
}

function resolveTarget(raw: string, lookup: TargetLookup): string | null {
  if (lookup.nodeIds.has(raw)) return raw
  const norm = raw.toLowerCase().replace(/\s+/g, "-")
  const byId = lookup.idByNorm.get(norm)
  if (byId) return byId
  // 与 wiki-graph 侧对齐:CJK 显示名链接经标题兜底(如 [[林烬]] → lin-jin),
  // 否则检索图恒空、相关度坍缩到类型亲和 floor(0.5),边权阈值全灭零边渲染。
  return lookup.titleByNorm.get(norm) ?? null
}

function neighbors(node: RetrievalNode): ReadonlySet<string> {
  const s = new Set<string>()
  for (const id of node.outLinks) s.add(id)
  for (const id of node.inLinks) s.add(id)
  return s
}

function degree(node: RetrievalNode): number {
  return node.outLinks.size + node.inLinks.size
}

// ── Core API ───────────────────────────────────────────────────────

function computeMdTreeFingerprint(mdFiles: readonly FileNode[]): { fingerprint: string; hasMtime: boolean } {
  let hasMtime = false
  const parts = mdFiles.map((f) => {
    const mtime = typeof f.mtime_ms === "number" && Number.isFinite(f.mtime_ms) && f.mtime_ms > 0
      ? f.mtime_ms
      : 0
    if (mtime > 0) hasMtime = true
    const size = typeof f.size === "number" && Number.isFinite(f.size) ? f.size : -1
    return `${f.path}\0${mtime}\0${size}`
  })
  parts.sort()
  return { fingerprint: `${mdFiles.length}|${parts.join("\n")}`, hasMtime }
}

function setAutoGraphCache(pp: string, entry: AutoGraphCacheEntry): void {
  if (autoGraphCache.has(pp)) {
    autoGraphCache.delete(pp)
  } else {
    while (autoGraphCache.size >= MAX_GRAPH_CACHE_ENTRIES) {
      const oldestKey = autoGraphCache.keys().next().value
      if (oldestKey === undefined) break
      autoGraphCache.delete(oldestKey)
    }
  }
  autoGraphCache.set(pp, entry)
}

async function buildRetrievalGraphAuto(pp: string): Promise<RetrievalGraph> {
  const inFlight = autoGraphInFlight.get(pp)
  if (inFlight) return inFlight

  const promise = (async (): Promise<RetrievalGraph> => {
    const wikiRoot = `${pp}/wiki`
    let tree: FileNode[]
    try {
      tree = await listDirectory(wikiRoot)
    } catch (err) {
      logger.warn("graph-relevance", "listDirectory wikiRoot failed", { wikiRoot, error: toErrorMessage(err) })
      return { nodes: new Map(), dataVersion: 0 }
    }

    const mdFiles = flattenMd(tree)
    const { fingerprint, hasMtime } = computeMdTreeFingerprint(mdFiles)
    const cached = autoGraphCache.get(pp)
    const now = Date.now()
    if (
      cached
      && cached.fingerprint === fingerprint
      && (cached.hasMtime || now - cached.builtAt < AUTO_GRAPH_NO_MTIME_TTL_MS)
    ) {
      autoGraphCache.delete(pp)
      autoGraphCache.set(pp, cached)
      return cached.graph
    }

    const nextVersion = (autoVersionSeq.get(pp) ?? 0) + 1
    autoVersionSeq.set(pp, nextVersion)
    const graph = await buildGraphFromFiles(mdFiles, nextVersion)
    setAutoGraphCache(pp, { fingerprint, hasMtime, builtAt: now, graph })
    return graph
  })().finally(() => {
    if (autoGraphInFlight.get(pp) === promise) {
      autoGraphInFlight.delete(pp)
    }
  })

  autoGraphInFlight.set(pp, promise)
  return promise
}

/** Build (or retrieve cached) retrieval graph for a project. */
export async function buildRetrievalGraph(
  projectPath: string,
  dataVersion?: number,
): Promise<RetrievalGraph> {
  const pp = normalizePath(projectPath)
  if (dataVersion === undefined) {
    return buildRetrievalGraphAuto(pp)
  }

  const key = `${pp}:${dataVersion}`
  const cached = graphCache.get(key)
  if (cached) {
    // LRU 刷新最近访问顺序
    graphCache.delete(key)
    graphCache.set(key, cached)
    return cached
  }

  // 同一项目升级 dataVersion 时淘汰旧版本条目，并限制总缓存上限防止无界增长
  const projectPrefix = `${pp}:`
  for (const existingKey of graphCache.keys()) {
    if (existingKey.startsWith(projectPrefix)) {
      graphCache.delete(existingKey)
    }
  }
  while (graphCache.size >= MAX_GRAPH_CACHE_ENTRIES) {
    const oldestKey = graphCache.keys().next().value
    if (oldestKey === undefined) break
    graphCache.delete(oldestKey)
  }

  const promise = buildGraphInternal(pp, dataVersion).catch((err) => {
    if (graphCache.get(key) === promise) graphCache.delete(key)
    throw err
  })
  graphCache.set(key, promise)
  return promise
}

async function buildGraphInternal(projectPath: string, dataVersion: number): Promise<RetrievalGraph> {
  const wikiRoot = `${projectPath}/wiki`
  let tree: FileNode[]
  try { tree = await listDirectory(wikiRoot) } catch (err) { logger.warn("graph-relevance", "listDirectory wikiRoot failed", { wikiRoot, error: toErrorMessage(err) }); return { nodes: new Map(), dataVersion } }

  const mdFiles = flattenMd(tree)
  return buildGraphFromFiles(mdFiles, dataVersion)
}

async function readMdFilesBounded(
  mdFiles: readonly FileNode[],
): Promise<Array<{ ok: true; content: string } | { ok: false; content: string }>> {
  if (mdFiles.length === 0) return []
  const out: Array<{ ok: true; content: string } | { ok: false; content: string }> = new Array(mdFiles.length)
  const workerCount = Math.min(GRAPH_READ_CONCURRENCY, mdFiles.length)
  let cursor = 0
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < mdFiles.length) {
      const idx = cursor
      cursor += 1
      const file = mdFiles[idx]!
      try {
        const content = await readFile(file.path)
        out[idx] = { ok: true, content }
      } catch (err) {
        logger.warn("graph-relevance", "readFile failed during graph build", { path: file.path, error: toErrorMessage(err) })
        out[idx] = { ok: false, content: "" }
      }
    }
  })
  await Promise.all(workers)
  return out
}

async function buildGraphFromFiles(mdFiles: readonly FileNode[], dataVersion: number): Promise<RetrievalGraph> {
  // First pass — read all files with bounded concurrency (16)
  type RawNode = {
    id: string; title: string; type: string; path: string
    sources: string[]; rawLinks: string[]
    rawRels: Array<{ target: string; relation: string }>; fileName: string
  }
  const rawNodes: RawNode[] = []

  // PAT-IM: 独立项受控并发读取（保序回填），再按原序串行过滤/push，历史跳过语义不变。
  const relevanceContents = await readMdFilesBounded(mdFiles)
  for (let relevanceIndex = 0; relevanceIndex < mdFiles.length; relevanceIndex += 1) {
    const file = mdFiles[relevanceIndex]
    const read = relevanceContents[relevanceIndex]
    if (!read.ok) continue
    const content = read.content
    const id = stemId(file.name)
    const fm = parseFrontmatter(content)
    if (fm.isHistorical) continue
    rawNodes.push({
      id, title: resolveNodeTitle(content, file.name, fm.title),
      type: fm.type, path: file.path, sources: fm.sources,
      rawLinks: extractWikilinks(content),
      rawRels: extractRelationLinks(content),
      fileName: file.name,
    })
  }

  const targetLookup = buildTargetLookup(rawNodes)

  // Second pass — resolve links in O(V + E)
  const outLinks = new Map<string, Set<string>>()
  const inLinks = new Map<string, Set<string>>()
  const relEdges = new Map<string, RelationEdge[]>()
  for (const id of targetLookup.nodeIds) { outLinks.set(id, new Set()); inLinks.set(id, new Set()); relEdges.set(id, []) }

  for (const raw of rawNodes) {
    for (const target of raw.rawLinks) {
      const rid = resolveTarget(target, targetLookup)
      if (!rid || rid === raw.id) continue
      outLinks.get(raw.id)!.add(rid)
      inLinks.get(rid)!.add(raw.id)
    }
    for (const rel of raw.rawRels) {
      const rid = resolveTarget(rel.target, targetLookup)
      if (!rid || rid === raw.id) continue
      relEdges.get(raw.id)!.push({ target: rid, relation: rel.relation })
    }
  }

  // Build immutable nodes
  const nodes = new Map<string, RetrievalNode>()
  for (const raw of rawNodes) {
    nodes.set(raw.id, {
      id: raw.id, title: raw.title, type: raw.type, path: raw.path,
      sources: Object.freeze([...raw.sources]),
      outLinks: Object.freeze(outLinks.get(raw.id) ?? new Set<string>()),
      inLinks: Object.freeze(inLinks.get(raw.id) ?? new Set<string>()),
      relationEdges: Object.freeze(relEdges.get(raw.id) ?? []),
    })
  }

  return { nodes, dataVersion }
}

/**
 * Calculate relevance score between two nodes using multiple signals:
 * direct links, source overlap, common neighbours (Adamic-Adar),
 * type affinity, and relation-type weights.
 */
export function calculateRelevance(
  nodeA: RetrievalNode,
  nodeB: RetrievalNode,
  graph: RetrievalGraph,
): number {
  if (nodeA.id === nodeB.id) return 0

  // Direct link
  const direct = ((nodeA.outLinks.has(nodeB.id) ? 1 : 0) + (nodeB.outLinks.has(nodeA.id) ? 1 : 0)) * W.directLink

  // Source overlap
  const srcA = new Set(nodeA.sources)
  let shared = 0
  for (const s of nodeB.sources) if (srcA.has(s)) shared++
  const sourceScore = shared * W.sourceOverlap

  // Common neighbours — Adamic-Adar
  const nbA = neighbors(nodeA)
  const nbB = neighbors(nodeB)
  let aa = 0
  for (const nid of nbA) {
    if (nbB.has(nid)) {
      const nb = graph.nodes.get(nid)
      if (nb) aa += 1 / Math.log(Math.max(degree(nb), 2))
    }
  }
  const neighborScore = aa * W.commonNeighbor

  // Type affinity
  const affMap = TYPE_AFFINITY[nodeA.type]
  const typeScore = (affMap?.[nodeB.type] ?? 0.5) * W.typeAffinity

  // Relation type match
  let relWeight = 0
  for (const e of nodeA.relationEdges) if (e.target === nodeB.id) relWeight += RELATION_WEIGHT[e.relation] ?? 0.5
  for (const e of nodeB.relationEdges) if (e.target === nodeA.id) relWeight += RELATION_WEIGHT[e.relation] ?? 0.5
  const relScore = relWeight * W.relationTypeMatch

  return direct + sourceScore + neighborScore + typeScore + relScore
}

/** Retrieve the most relevant nodes for a given node. */
export function getRelatedNodes(
  nodeId: string,
  graph: RetrievalGraph,
  limit: number = 5,
): ReadonlyArray<{ node: RetrievalNode; relevance: number }> {
  const source = graph.nodes.get(nodeId)
  if (!source) return []

  // 循环外预计算 source 的 sources 集合、邻居 Adamic-Adar 权重与关系边权重，避免 V 次重复构建
  const srcA = new Set(source.sources)
  const nbAWeights: Array<[string, number]> = []
  for (const nid of neighbors(source)) {
    const nb = graph.nodes.get(nid)
    if (nb) nbAWeights.push([nid, 1 / Math.log(Math.max(degree(nb), 2))])
  }
  const affMap = TYPE_AFFINITY[source.type]
  const sourceRelByTarget = new Map<string, number>()
  for (const e of source.relationEdges) {
    sourceRelByTarget.set(e.target, (sourceRelByTarget.get(e.target) ?? 0) + (RELATION_WEIGHT[e.relation] ?? 0.5))
  }

  const scored: Array<{ node: RetrievalNode; relevance: number }> = []
  for (const [id, node] of graph.nodes) {
    if (id === nodeId) continue
    const direct = ((source.outLinks.has(id) ? 1 : 0) + (node.outLinks.has(nodeId) ? 1 : 0)) * W.directLink
    let shared = 0
    if (srcA.size > 0) {
      for (const s of node.sources) if (srcA.has(s)) shared += 1
    }
    const sourceScore = shared * W.sourceOverlap

    let aa = 0
    if (nbAWeights.length > 0 && (node.outLinks.size > 0 || node.inLinks.size > 0)) {
      for (const [nid, invLogDeg] of nbAWeights) {
        if (node.outLinks.has(nid) || node.inLinks.has(nid)) aa += invLogDeg
      }
    }
    const neighborScore = aa * W.commonNeighbor
    const typeScore = (affMap?.[node.type] ?? 0.5) * W.typeAffinity

    let relWeight = sourceRelByTarget.get(id) ?? 0
    for (const e of node.relationEdges) {
      if (e.target === nodeId) relWeight += RELATION_WEIGHT[e.relation] ?? 0.5
    }
    const relScore = relWeight * W.relationTypeMatch
    const rel = direct + sourceScore + neighborScore + typeScore + relScore
    /* v8 ignore next */
    if (rel > 0) scored.push({ node, relevance: rel })
  }

  scored.sort((a, b) => b.relevance - a.relevance)
  return scored.slice(0, limit)
}

/** Clear the in-memory graph cache. */
export function clearGraphCache(): void {
  graphCache.clear()
  autoGraphCache.clear()
  autoGraphInFlight.clear()
  autoVersionSeq.clear()
}
