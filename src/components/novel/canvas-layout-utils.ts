// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * 画布通用布局工具：
 * 1. 平行边（含双向互指与同对多关系边）车道分配与标签偏移，避免路径与文字重叠；
 * 2. 脏节点增量包围盒缓存（节点数 >= 80 启用 O(dirty) 更新，切项目/主题/缩放变更全量失效）。
 */

export interface ParallelEdgeDescriptor {
  readonly id: string
  readonly source: string
  readonly target: string
}

export interface ParallelEdgeLane {
  readonly laneIndex: number
  readonly laneCount: number
  readonly offsetPx: number
  readonly labelOffsetY: number
}

/** 为共享同一对端点的多条平行/反向边分配居中对称车道偏移量。 */
export function assignParallelEdgeLanes<T extends ParallelEdgeDescriptor>(
  edges: readonly T[],
  laneSpacingPx = 24,
): Map<string, ParallelEdgeLane> {
  const groups = new Map<string, T[]>()
  for (const edge of edges) {
    const pairKey = edge.source <= edge.target
      ? `${edge.source}::${edge.target}`
      : `${edge.target}::${edge.source}`
    const bucket = groups.get(pairKey)
    if (bucket) {
      bucket.push(edge)
    } else {
      groups.set(pairKey, [edge])
    }
  }

  const result = new Map<string, ParallelEdgeLane>()
  const safeSpacing = Number.isFinite(laneSpacingPx) && laneSpacingPx > 0 ? laneSpacingPx : 24
  for (const bucket of groups.values()) {
    const laneCount = bucket.length
    const center = (laneCount - 1) / 2
    bucket.forEach((edge, laneIndex) => {
      const signedStep = laneIndex - center
      const offsetPx = laneCount <= 1 ? 0 : Math.round(signedStep * safeSpacing)
      const labelOffsetY = laneCount <= 1 ? 0 : Math.round(signedStep * (safeSpacing * 0.75))
      result.set(edge.id, { laneIndex, laneCount, offsetPx, labelOffsetY })
    })
  }
  return result
}

export interface NodeBBoxEntry {
  readonly id: string
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface CanvasBBox {
  readonly minX: number
  readonly minY: number
  readonly maxX: number
  readonly maxY: number
  readonly width: number
  readonly height: number
}

const INCREMENTAL_BBOX_NODE_THRESHOLD = 80

interface StoredRect {
  readonly minX: number
  readonly minY: number
  readonly maxX: number
  readonly maxY: number
}

function toStoredRect(entry: NodeBBoxEntry): StoredRect {
  const w = Number.isFinite(entry.width) && entry.width > 0 ? entry.width : 0
  const h = Number.isFinite(entry.height) && entry.height > 0 ? entry.height : 0
  return {
    minX: entry.x,
    minY: entry.y,
    maxX: entry.x + w,
    maxY: entry.y + h,
  }
}

function finalizeBBox(minX: number, minY: number, maxX: number, maxY: number): CanvasBBox {
  return { minX, minY, maxX, maxY, width: Math.max(0, maxX - minX), height: Math.max(0, maxY - minY) }
}

/** 脏节点增量包围盒缓存：节点数 >= 80 时仅重算受影响边界，环境键变更自动全量失效。 */
export class IncrementalNodeBBoxCache {
  private readonly rects = new Map<string, StoredRect>()
  private contextKey: string | null = null
  private cached: CanvasBBox | null = null
  private fullRecomputeCount = 0
  private incrementalUpdateCount = 0

  invalidate(): void {
    this.rects.clear()
    this.cached = null
    this.contextKey = null
  }

  getStats(): { nodeCount: number; fullRecomputeCount: number; incrementalUpdateCount: number } {
    return {
      nodeCount: this.rects.size,
      fullRecomputeCount: this.fullRecomputeCount,
      incrementalUpdateCount: this.incrementalUpdateCount,
    }
  }

  private recomputeFull(): CanvasBBox | null {
    this.fullRecomputeCount += 1
    if (this.rects.size === 0) {
      this.cached = null
      return null
    }
    let minX = Number.POSITIVE_INFINITY
    let minY = Number.POSITIVE_INFINITY
    let maxX = Number.NEGATIVE_INFINITY
    let maxY = Number.NEGATIVE_INFINITY
    for (const rect of this.rects.values()) {
      if (rect.minX < minX) minX = rect.minX
      if (rect.minY < minY) minY = rect.minY
      if (rect.maxX > maxX) maxX = rect.maxX
      if (rect.maxY > maxY) maxY = rect.maxY
    }
    this.cached = finalizeBBox(minX, minY, maxX, maxY)
    return this.cached
  }

  /** 同步整图节点快照；contextKey（项目/主题/缩放档）变更时全量失效重算。 */
  syncNodes(nodes: readonly NodeBBoxEntry[], contextKey: string): CanvasBBox | null {
    if (this.contextKey !== contextKey || nodes.length < INCREMENTAL_BBOX_NODE_THRESHOLD || this.cached === null) {
      this.rects.clear()
      this.contextKey = contextKey
      for (const node of nodes) {
        this.rects.set(node.id, toStoredRect(node))
      }
      return this.recomputeFull()
    }

    if (nodes.length !== this.rects.size) {
      this.rects.clear()
      for (const node of nodes) {
        this.rects.set(node.id, toStoredRect(node))
      }
      return this.recomputeFull()
    }

    const dirty: NodeBBoxEntry[] = []
    for (const node of nodes) {
      const prev = this.rects.get(node.id)
      const next = toStoredRect(node)
      if (!prev) {
        this.rects.clear()
        for (const item of nodes) this.rects.set(item.id, toStoredRect(item))
        return this.recomputeFull()
      }
      if (prev.minX !== next.minX || prev.minY !== next.minY || prev.maxX !== next.maxX || prev.maxY !== next.maxY) {
        dirty.push(node)
      }
    }
    if (dirty.length === 0) return this.cached
    return this.updateDirtyNodes(dirty)
  }

  /** 仅按脏节点列表做增量更新；若边界节点向内收缩则回退全量重算保证包围盒紧致。 */
  updateDirtyNodes(dirtyNodes: readonly NodeBBoxEntry[]): CanvasBBox | null {
    if (dirtyNodes.length === 0) return this.cached
    if (this.cached === null || this.rects.size < INCREMENTAL_BBOX_NODE_THRESHOLD) {
      for (const node of dirtyNodes) this.rects.set(node.id, toStoredRect(node))
      return this.recomputeFull()
    }

    let { minX, minY, maxX, maxY } = this.cached
    let shrunkBoundary = false
    for (const node of dirtyNodes) {
      const prev = this.rects.get(node.id)
      const next = toStoredRect(node)
      this.rects.set(node.id, next)
      if (
        prev
        && ((prev.minX === minX && next.minX > minX)
          || (prev.minY === minY && next.minY > minY)
          || (prev.maxX === maxX && next.maxX < maxX)
          || (prev.maxY === maxY && next.maxY < maxY))
      ) {
        shrunkBoundary = true
      }
      if (next.minX < minX) minX = next.minX
      if (next.minY < minY) minY = next.minY
      if (next.maxX > maxX) maxX = next.maxX
      if (next.maxY > maxY) maxY = next.maxY
    }

    if (shrunkBoundary) return this.recomputeFull()
    this.incrementalUpdateCount += 1
    this.cached = finalizeBBox(minX, minY, maxX, maxY)
    return this.cached
  }
}
