// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * 画布通用布局工具：
 * 平行边（含双向互指与同对多关系边）车道分配与标签偏移，避免路径与文字重叠。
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
