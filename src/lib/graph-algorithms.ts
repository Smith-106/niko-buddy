// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * Nowledge Mem (nmem) 风格图谱算法纯逻辑层：
 * - 动态分辨率 Louvain 社区聚类（Resolution 0.1–3.0）
 * - 幂迭代 PageRank 节点影响力计算与 High Impact 判定
 * - BFS 最短路径探查（含逐跳方向与关系标签）
 * - 多选节点的共同直连邻居分析
 * - 距指定焦点的最短跳数表（供 Hover 卡片展示 hops）
 */

import { UndirectedGraph } from "graphology"
import louvain from "graphology-communities-louvain"
import type { CommunityInfo, GraphEdge, GraphNode } from "./wiki-graph"

export interface LouvainClusterResult {
  readonly resolution: number
  readonly assignments: Map<string, number>
  readonly communities: CommunityInfo[]
}

export interface PageRankEntry {
  readonly nodeId: string
  readonly rawScore: number
  /** 相对最高得分归一化到 [0, 1]，用于进度条与节点半径缩放 */
  readonly normalizedScore: number
  /** 百分比整数 [0..100] */
  readonly percent: number
  /** 是否进入前 20% 核心枢纽（High Impact） */
  readonly isHighImpact: boolean
}

export interface PageRankResult {
  readonly entries: Map<string, PageRankEntry>
  readonly ranked: readonly PageRankEntry[]
}

export interface ShortestPathHop {
  readonly fromId: string
  readonly toId: string
  readonly relation: string
  readonly direction: "outgoing" | "incoming"
  readonly edgeKey: string
}

export interface ShortestPathResult {
  readonly found: boolean
  readonly startId: string
  readonly endId: string
  readonly nodeIds: readonly string[]
  readonly edgeKeys: readonly string[]
  readonly hops: readonly ShortestPathHop[]
}

const MIN_RESOLUTION = 0.1
const MAX_RESOLUTION = 3.0

/** 规范化 Louvain 分辨率参数到安全区间 [0.1, 3.0] */
export function clampLouvainResolution(value: number): number {
  if (!Number.isFinite(value)) return 1.0
  return Math.max(MIN_RESOLUTION, Math.min(MAX_RESOLUTION, Math.round(value * 10) / 10))
}

/**
 * 运行带分辨率参数的 Louvain 社区聚类，并输出按规模降序重编号后的社区列表。
 * 纯函数，零副作用，可直接驱动画布重着色与社区气泡重绘。
 */
export function runLouvainClustering(
  nodes: readonly GraphNode[],
  edges: readonly GraphEdge[],
  rawResolution = 1.0,
): LouvainClusterResult {
  const resolution = clampLouvainResolution(rawResolution)
  if (nodes.length === 0) {
    return { resolution, assignments: new Map(), communities: [] }
  }

  const g = new UndirectedGraph()
  for (const node of nodes) {
    if (!g.hasNode(node.id)) g.addNode(node.id)
  }
  for (const edge of edges) {
    if (edge.source === edge.target) continue
    if (!g.hasNode(edge.source) || !g.hasNode(edge.target)) continue
    const w = Math.max(0.1, edge.weight || 1)
    const forward = `${edge.source}->${edge.target}`
    const reverse = `${edge.target}->${edge.source}`
    const existing = g.hasEdge(forward) ? forward : g.hasEdge(reverse) ? reverse : null
    if (existing) {
      const prevW = Number(g.getEdgeAttribute(existing, "weight")) || 0
      g.setEdgeAttribute(existing, "weight", prevW + w)
    } else {
      g.addEdgeWithKey(forward, edge.source, edge.target, { weight: w })
    }
  }

  const rawMap: Record<string, number> = louvain(g, { resolution })
  const assignments = new Map<string, number>(
    Object.entries(rawMap).map(([id, cid]) => [id, cid]),
  )

  const groups = new Map<number, string[]>()
  for (const [nodeId, commId] of assignments) {
    const list = groups.get(commId) ?? []
    list.push(nodeId)
    groups.set(commId, list)
  }

  const edgeSet = new Set<string>()
  for (const edge of edges) {
    edgeSet.add(`${edge.source}:::${edge.target}`)
    edgeSet.add(`${edge.target}:::${edge.source}`)
  }

  const nodeInfo = new Map(nodes.map((n) => [n.id, n]))
  const communities: CommunityInfo[] = []

  for (const [commId, memberIds] of groups) {
    const n = memberIds.length
    let intraEdges = 0
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        if (edgeSet.has(`${memberIds[i]}:::${memberIds[j]}`)) intraEdges += 1
      }
    }
    const possibleEdges = n > 1 ? (n * (n - 1)) / 2 : 1
    const cohesion = intraEdges / possibleEdges
    const sorted = [...memberIds].sort(
      (a, b) => (nodeInfo.get(b)?.linkCount ?? 0) - (nodeInfo.get(a)?.linkCount ?? 0),
    )
    const topNodes = sorted.slice(0, 5).map((id) => nodeInfo.get(id)?.label || id)
    communities.push({ id: commId, nodeCount: n, cohesion, topNodes })
  }

  communities.sort((a, b) => b.nodeCount - a.nodeCount || b.cohesion - a.cohesion)
  const idRemap = new Map<number, number>()
  communities.forEach((c, idx) => {
    idRemap.set(c.id, idx)
    c.id = idx
  })
  for (const [nodeId, oldId] of assignments) {
    assignments.set(nodeId, idRemap.get(oldId) ?? 0)
  }

  return { resolution, assignments, communities }
}

/**
 * 计算无向加权图上的迭代 PageRank（阻尼系数 0.85，默认 25 轮收敛）。
 * 输出归一化影响力与核心枢纽标记（Top 20%，至少 1 个）。
 */
export function computePageRank(
  nodes: readonly GraphNode[],
  edges: readonly GraphEdge[],
  options?: { damping?: number; iterations?: number },
): PageRankResult {
  const nodeIds = Array.from(new Set(nodes.map((node) => node.id)))
  const n = nodeIds.length
  if (n === 0) {
    return { entries: new Map(), ranked: [] }
  }

  const damping = options?.damping ?? 0.85
  const iterations = Math.max(5, Math.min(60, options?.iterations ?? 25))
  const nodeSet = new Set(nodeIds)

  const neighbors = new Map<string, Array<{ to: string; weight: number }>>()
  const totalWeight = new Map<string, number>()
  for (const id of nodeIds) {
    neighbors.set(id, [])
    totalWeight.set(id, 0)
  }

  for (const edge of edges) {
    if (edge.source === edge.target) continue
    if (!nodeSet.has(edge.source) || !nodeSet.has(edge.target)) continue
    const w = Math.max(0.1, Number.isFinite(edge.weight) ? edge.weight : 1)
    neighbors.get(edge.source)!.push({ to: edge.target, weight: w })
    neighbors.get(edge.target)!.push({ to: edge.source, weight: w })
    totalWeight.set(edge.source, (totalWeight.get(edge.source) ?? 0) + w)
    totalWeight.set(edge.target, (totalWeight.get(edge.target) ?? 0) + w)
  }

  let ranks = new Map<string, number>()
  const initial = 1 / n
  for (const id of nodeIds) ranks.set(id, initial)

  for (let iter = 0; iter < iterations; iter += 1) {
    const next = new Map<string, number>()
    let danglingSum = 0
    for (const id of nodeIds) {
      if ((totalWeight.get(id) ?? 0) <= 0) {
        danglingSum += ranks.get(id) ?? 0
      }
    }
    const base = (1 - damping) / n + (damping * danglingSum) / n
    for (const id of nodeIds) next.set(id, base)

    for (const id of nodeIds) {
      const wSum = totalWeight.get(id) ?? 0
      if (wSum <= 0) continue
      const share = (ranks.get(id) ?? 0) * damping
      for (const link of neighbors.get(id)!) {
        next.set(link.to, (next.get(link.to) ?? 0) + share * (link.weight / wSum))
      }
    }
    ranks = next
  }

  let maxRaw = 0
  for (const score of ranks.values()) {
    if (score > maxRaw) maxRaw = score
  }
  const safeMax = maxRaw > 0 ? maxRaw : 1

  const sortedIds = [...nodeIds].sort(
    (a, b) => (ranks.get(b) ?? 0) - (ranks.get(a) ?? 0) || a.localeCompare(b),
  )
  const highImpactCutoff = Math.max(1, Math.ceil(n * 0.2))
  const highImpactSet = new Set(
    sortedIds.slice(0, highImpactCutoff).filter((id) => (totalWeight.get(id) ?? 0) > 0),
  )

  const entries = new Map<string, PageRankEntry>()
  const ranked: PageRankEntry[] = []
  for (const id of sortedIds) {
    const rawScore = ranks.get(id) ?? 0
    const normalizedScore = Math.max(0, Math.min(1, rawScore / safeMax))
    const entry: PageRankEntry = {
      nodeId: id,
      rawScore,
      normalizedScore,
      percent: Math.round(normalizedScore * 100),
      isHighImpact: highImpactSet.has(id),
    }
    entries.set(id, entry)
    ranked.push(entry)
  }

  return { entries, ranked }
}

interface AdjStep {
  readonly to: string
  readonly relation: string
  readonly direction: "outgoing" | "incoming"
  readonly edgeKey: string
}

/**
 * 在无向投影上用 BFS 搜索两个节点间的最短路径，并保留每一跳的原始方向与关系名。
 */
export function findShortestPath(
  nodes: readonly GraphNode[],
  edges: readonly GraphEdge[],
  startId: string,
  endId: string,
): ShortestPathResult {
  const empty: ShortestPathResult = {
    found: false,
    startId,
    endId,
    nodeIds: [],
    edgeKeys: [],
    hops: [],
  }
  if (!startId || !endId) return empty
  const nodeSet = new Set(nodes.map((n) => n.id))
  if (!nodeSet.has(startId) || !nodeSet.has(endId)) return empty
  if (startId === endId) {
    return { found: true, startId, endId, nodeIds: [startId], edgeKeys: [], hops: [] }
  }

  const adj = new Map<string, AdjStep[]>()
  for (const edge of edges) {
    if (!nodeSet.has(edge.source) || !nodeSet.has(edge.target)) continue
    if (edge.source === edge.target) continue
    const key = `${edge.source}->${edge.target}`
    const rel = edge.relation?.trim() ?? ""
    const outList = adj.get(edge.source) ?? []
    outList.push({ to: edge.target, relation: rel, direction: "outgoing", edgeKey: key })
    adj.set(edge.source, outList)
    const inList = adj.get(edge.target) ?? []
    inList.push({ to: edge.source, relation: rel, direction: "incoming", edgeKey: key })
    adj.set(edge.target, inList)
  }

  const visited = new Set<string>([startId])
  const parent = new Map<string, { prevId: string; step: AdjStep }>()
  const queue: string[] = [startId]
  let found = false

  while (queue.length > 0) {
    const current = queue.shift()!
    if (current === endId) {
      found = true
      break
    }
    for (const step of adj.get(current) ?? []) {
      if (visited.has(step.to)) continue
      visited.add(step.to)
      parent.set(step.to, { prevId: current, step })
      queue.push(step.to)
    }
  }

  if (!found) return empty

  const nodeIds: string[] = []
  const edgeKeys: string[] = []
  const hops: ShortestPathHop[] = []
  let cursor = endId
  while (cursor !== startId) {
    nodeIds.push(cursor)
    const link = parent.get(cursor)
    if (!link) break
    edgeKeys.push(link.step.edgeKey)
    hops.push({
      fromId: link.prevId,
      toId: cursor,
      relation: link.step.relation,
      direction: link.step.direction,
      edgeKey: link.step.edgeKey,
    })
    cursor = link.prevId
  }
  nodeIds.push(startId)
  nodeIds.reverse()
  edgeKeys.reverse()
  hops.reverse()

  return { found: true, startId, endId, nodeIds, edgeKeys, hops }
}

/** 找出所有选中节点的共同直连邻居（不含选中节点本身） */
export function findSharedNeighbors(
  edges: readonly GraphEdge[],
  selectedIds: readonly string[],
): string[] {
  const uniqueSelected = Array.from(new Set(selectedIds))
  if (uniqueSelected.length < 2) return []
  const selectedSet = new Set(uniqueSelected)

  const neighborSets = new Map<string, Set<string>>()
  for (const id of uniqueSelected) neighborSets.set(id, new Set())

  for (const edge of edges) {
    if (edge.source === edge.target) continue
    if (selectedSet.has(edge.source) && !selectedSet.has(edge.target)) {
      neighborSets.get(edge.source)!.add(edge.target)
    }
    if (selectedSet.has(edge.target) && !selectedSet.has(edge.source)) {
      neighborSets.get(edge.target)!.add(edge.source)
    }
  }

  const [first, ...rest] = uniqueSelected
  const firstNeighbors = neighborSets.get(first)
  if (!firstNeighbors || firstNeighbors.size === 0) return []

  const shared: string[] = []
  for (const candidate of firstNeighbors) {
    if (rest.every((id) => neighborSets.get(id)?.has(candidate))) {
      shared.push(candidate)
    }
  }
  return shared.sort()
}

/** 计算节点到指定原点的 BFS 跳数表（供 Hover 微卡展示 hops） */
export function computeNodeHops(
  edges: readonly GraphEdge[],
  originId: string | null,
  maxHops = 5,
): Map<string, number> {
  const hops = new Map<string, number>()
  if (!originId) return hops

  const adj = new Map<string, string[]>()
  for (const edge of edges) {
    if (edge.source === edge.target) continue
    const a = adj.get(edge.source) ?? []
    a.push(edge.target)
    adj.set(edge.source, a)
    const b = adj.get(edge.target) ?? []
    b.push(edge.source)
    adj.set(edge.target, b)
  }

  hops.set(originId, 0)
  const queue: Array<{ id: string; depth: number }> = [{ id: originId, depth: 0 }]
  while (queue.length > 0) {
    const current = queue.shift()!
    if (current.depth >= maxHops) continue
    for (const nextId of adj.get(current.id) ?? []) {
      if (hops.has(nextId)) continue
      const nextDepth = current.depth + 1
      hops.set(nextId, nextDepth)
      queue.push({ id: nextId, depth: nextDepth })
    }
  }
  return hops
}
