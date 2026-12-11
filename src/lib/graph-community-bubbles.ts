// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * Nowledge Mem (nmem) 风格社区聚类气泡几何算法：
 * - 单节点：柔和圆形轮廓
 * - 双节点：圆角胶囊轮廓
 * - ≥3 节点：Monotone Chain 2D 凸包 + 外扩圆润 Padding + 闭合平滑三次贝塞尔曲线（Metaball 柔和水彩轮廓）
 * - 同时提供点在多边形内判定（供套索 Lasso 框选使用）
 */

export interface Point2D {
  readonly x: number
  readonly y: number
}

export interface CommunityBubbleInput {
  readonly communityId: number
  readonly label: string
  readonly color: string
  readonly points: readonly Point2D[]
}

export interface CommunityBubbleShape {
  readonly communityId: number
  readonly label: string
  readonly color: string
  readonly nodeCount: number
  readonly pathData: string
  readonly labelPos: Point2D
}

function cross(o: Point2D, a: Point2D, b: Point2D): number {
  return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x)
}

/** Monotone Chain 计算 2D 凸包顶点（逆时针顺序） */
export function computeConvexHull(points: readonly Point2D[]): Point2D[] {
  const unique = deduplicatePoints(points)
  if (unique.length <= 2) return unique

  const sorted = [...unique].sort((a, b) => a.x - b.x || a.y - b.y)
  const lower: Point2D[] = []
  for (const p of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
      lower.pop()
    }
    lower.push(p)
  }

  const upper: Point2D[] = []
  for (let i = sorted.length - 1; i >= 0; i -= 1) {
    const p = sorted[i]
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
      upper.pop()
    }
    upper.push(p)
  }

  lower.pop()
  upper.pop()
  return [...lower, ...upper]
}

function deduplicatePoints(points: readonly Point2D[]): Point2D[] {
  const seen = new Set<string>()
  const out: Point2D[] = []
  for (const p of points) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue
    const key = `${Math.round(p.x * 2)}:${Math.round(p.y * 2)}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(p)
  }
  return out
}

function centroidOf(points: readonly Point2D[]): Point2D {
  let sx = 0
  let sy = 0
  for (const p of points) {
    sx += p.x
    sy += p.y
  }
  const count = Math.max(1, points.length)
  return { x: sx / count, y: sy / count }
}

/** 将凸包每个顶点沿质心向外扩张 padding，并插值边中点使弧度更丰满自然 */
function expandHull(hull: readonly Point2D[], padding: number): Point2D[] {
  const center = centroidOf(hull)
  const expanded: Point2D[] = []
  for (let i = 0; i < hull.length; i += 1) {
    const curr = hull[i]
    const dx = curr.x - center.x
    const dy = curr.y - center.y
    const dist = Math.hypot(dx, dy) || 1
    expanded.push({
      x: curr.x + (dx / dist) * padding,
      y: curr.y + (dy / dist) * padding,
    })
  }
  return expanded
}

function buildCirclePath(center: Point2D, radius: number): string {
  const r = Math.max(12, radius)
  const cy = center.y.toFixed(1)
  const rr = r.toFixed(1)
  return `M ${(center.x - r).toFixed(1)} ${cy} A ${rr} ${rr} 0 1 0 ${(center.x + r).toFixed(1)} ${cy} A ${rr} ${rr} 0 1 0 ${(center.x - r).toFixed(1)} ${cy} Z`
}

function buildCapsulePath(a: Point2D, b: Point2D, padding: number): string {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const len = Math.hypot(dx, dy)
  if (len < 1) return buildCirclePath(a, padding)
  const nx = (-dy / len) * padding
  const ny = (dx / len) * padding
  const p1 = { x: a.x + nx, y: a.y + ny }
  const p2 = { x: b.x + nx, y: b.y + ny }
  const p3 = { x: b.x - nx, y: b.y - ny }
  const p4 = { x: a.x - nx, y: a.y - ny }
  const r = padding.toFixed(1)
  return [
    `M ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`,
    `L ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`,
    `A ${r} ${r} 0 0 0 ${p3.x.toFixed(1)} ${p3.y.toFixed(1)}`,
    `L ${p4.x.toFixed(1)} ${p4.y.toFixed(1)}`,
    `A ${r} ${r} 0 0 0 ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`,
    "Z",
  ].join(" ")
}

/** 闭合 Catmull-Rom 转 SVG 三次贝塞尔曲线，呈现有机水彩气泡轮廓 */
function buildClosedSmoothSplinePath(pts: readonly Point2D[], tension = 0.28): string {
  const n = pts.length
  if (n < 3) return ""
  const commands: string[] = [`M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`]
  for (let i = 0; i < n; i += 1) {
    const p0 = pts[(i - 1 + n) % n]
    const p1 = pts[i]
    const p2 = pts[(i + 1) % n]
    const p3 = pts[(i + 2) % n]
    const cp1x = p1.x + (p2.x - p0.x) * tension
    const cp1y = p1.y + (p2.y - p0.y) * tension
    const cp2x = p2.x - (p3.x - p1.x) * tension
    const cp2y = p2.y - (p3.y - p1.y) * tension
    commands.push(
      `C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`,
    )
  }
  commands.push("Z")
  return commands.join(" ")
}

/**
 * 为社区点集生成平滑 SVG 气泡路径与顶部边缘标签坐标。
 * 默认忽略仅含 1 个节点的孤立社区（可通过 minNodesPerBubble 调整）。
 */
export function buildCommunityBubbleShapes(
  inputs: readonly CommunityBubbleInput[],
  options?: { padding?: number; minNodesPerBubble?: number },
): CommunityBubbleShape[] {
  const padding = Math.max(16, options?.padding ?? 34)
  const minNodes = Math.max(1, options?.minNodesPerBubble ?? 2)
  const shapes: CommunityBubbleShape[] = []

  for (const input of inputs) {
    const valid = deduplicatePoints(input.points)
    if (valid.length < minNodes) continue

    let pathData: string
    let labelPos: Point2D

    if (valid.length === 1) {
      pathData = buildCirclePath(valid[0], padding)
      labelPos = { x: valid[0].x, y: valid[0].y - padding - 6 }
    } else {
      const hull = computeConvexHull(valid)
      if (hull.length === 1) {
        pathData = buildCirclePath(hull[0], padding)
        labelPos = { x: hull[0].x, y: hull[0].y - padding - 6 }
      } else if (hull.length === 2) {
        pathData = buildCapsulePath(hull[0], hull[1], padding)
        const midX = (hull[0].x + hull[1].x) / 2
        const topY = Math.min(hull[0].y, hull[1].y) - padding - 6
        labelPos = { x: midX, y: topY }
      } else {
        const expanded = expandHull(hull, padding)
        pathData = buildClosedSmoothSplinePath(expanded)
        const center = centroidOf(expanded)
        let minY = Infinity
        for (const p of expanded) {
          if (p.y < minY) minY = p.y
        }
        labelPos = { x: center.x, y: minY - 6 }
      }
    }

    shapes.push({
      communityId: input.communityId,
      label: input.label,
      color: input.color,
      nodeCount: input.points.length,
      pathData,
      labelPos,
    })
  }

  return shapes
}

/** 射线法判定点是否在套索多边形内（支持任意凹多边形） */
export function isPointInPolygon(point: Point2D, polygon: readonly Point2D[]): boolean {
  if (polygon.length < 3) return false
  let inside = false
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i, i += 1) {
    const xi = polygon[i].x
    const yi = polygon[i].y
    const xj = polygon[j].x
    const yj = polygon[j].y
    const intersects =
      yi > point.y !== yj > point.y &&
      point.x < ((xj - xi) * (point.y - yi)) / (yj - yi) + xi
    if (intersects) inside = !inside
  }
  return inside
}
