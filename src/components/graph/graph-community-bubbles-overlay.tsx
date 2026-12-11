// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * Nowledge Mem (nmem) 风格社区聚类气泡覆盖层：
 * 挂载于 SigmaContainer 内部，监听 Sigma 的 afterRender 事件并按 rAF 节流同步屏幕坐标，
 * 绘制平滑有机凸包（Metaball 柔和水彩轮廓）+ 社区主题标签；pointer-events: none 不干扰交互。
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { useSigma } from "@react-sigma/core"
import type { CommunityInfo } from "@/lib/wiki-graph"
import {
  buildCommunityBubbleShapes,
  type CommunityBubbleInput,
  type CommunityBubbleShape,
  type Point2D,
} from "@/lib/graph-community-bubbles"
import { COMMUNITY_COLORS, getReadableAccentColor, hexToRgba } from "@/lib/graph-style"
import { logger, toErrorMessage } from "@/lib/utils"

export interface GraphCommunityBubblesOverlayProps {
  readonly enabled: boolean
  readonly communities: readonly CommunityInfo[]
  readonly isDarkTheme: boolean
  readonly activeCommunityId?: number | null
}

type SigmaWithEvents = ReturnType<typeof useSigma> & {
  on?: (event: string, listener: () => void) => void
  off?: (event: string, listener: () => void) => void
  graphToViewport?: (coords: Point2D) => Point2D
}

function collectCommunityBubbleShapes(
  sigma: SigmaWithEvents,
  communities: readonly CommunityInfo[],
): CommunityBubbleShape[] {
  if (typeof sigma.graphToViewport !== "function") return []
  let graph: ReturnType<SigmaWithEvents["getGraph"]>
  try {
    graph = sigma.getGraph()
  } catch (err) {
    logger.warn("GraphCommunityBubbles", "getGraph failed", { error: toErrorMessage(err) })
    return []
  }
  if (!graph || graph.order === 0) return []

  const grouped = new Map<number, Point2D[]>()
  graph.forEachNode((_nodeId, attrs) => {
    const commId = typeof attrs.community === "number" ? attrs.community : 0
    const x = typeof attrs.x === "number" ? attrs.x : NaN
    const y = typeof attrs.y === "number" ? attrs.y : NaN
    if (!Number.isFinite(x) || !Number.isFinite(y)) return
    try {
      const pt = sigma.graphToViewport!({ x, y })
      if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return
      const list = grouped.get(commId) ?? []
      list.push(pt)
      grouped.set(commId, list)
    } catch (err) {
      logger.warn("GraphCommunityBubbles", "graphToViewport failed", { error: toErrorMessage(err) })
    }
  })

  const commById = new Map(communities.map((c) => [c.id, c]))
  const inputs: CommunityBubbleInput[] = []
  for (const [commId, pts] of grouped) {
    const info = commById.get(commId)
    inputs.push({
      communityId: commId,
      label: info?.topNodes[0] ?? `#${commId + 1}`,
      color: COMMUNITY_COLORS[Math.abs(commId) % COMMUNITY_COLORS.length],
      points: pts,
    })
  }
  return buildCommunityBubbleShapes(inputs, { padding: 34, minNodesPerBubble: 2 })
}

export function GraphCommunityBubblesOverlay({
  enabled,
  communities,
  isDarkTheme,
  activeCommunityId = null,
}: GraphCommunityBubblesOverlayProps) {
  const sigma = useSigma() as SigmaWithEvents
  const [shapes, setShapes] = useState<CommunityBubbleShape[]>([])
  const rafRef = useRef<number | null>(null)
  const communitiesRef = useRef(communities)
  communitiesRef.current = communities

  const recompute = useCallback(() => {
    if (!enabled) {
      setShapes([])
      return
    }
    setShapes(collectCommunityBubbleShapes(sigma, communitiesRef.current))
  }, [enabled, sigma])

  useEffect(() => {
    if (!enabled) {
      setShapes([])
      return
    }
    const schedule = () => {
      if (rafRef.current !== null) return
      if (typeof requestAnimationFrame === "function") {
        rafRef.current = requestAnimationFrame(() => {
          rafRef.current = null
          recompute()
        })
      } else {
        recompute()
      }
    }

    schedule()
    if (typeof sigma.on === "function") {
      sigma.on("afterRender", schedule)
    }
    return () => {
      if (rafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
      if (typeof sigma.off === "function") {
        sigma.off("afterRender", schedule)
      }
    }
  }, [enabled, sigma, recompute, communities])

  if (!enabled || shapes.length === 0) return null

  return (
    <svg
      data-testid="graph-community-bubbles"
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 z-[1] h-full w-full overflow-visible"
    >
      {shapes.map((shape) => {
        const isFocused = activeCommunityId === shape.communityId
        const isMuted = activeCommunityId !== null && !isFocused
        const fillAlpha = isFocused
          ? (isDarkTheme ? 0.24 : 0.28)
          : isMuted
            ? (isDarkTheme ? 0.05 : 0.06)
            : (isDarkTheme ? 0.14 : 0.16)
        const strokeAlpha = isFocused
          ? (isDarkTheme ? 0.72 : 0.78)
          : isMuted
            ? 0.15
            : (isDarkTheme ? 0.42 : 0.46)
        const textAlpha = isMuted ? 0.35 : 0.92

        return (
          <g key={shape.communityId} data-community-bubble={shape.communityId}>
            <path
              d={shape.pathData}
              fill={hexToRgba(shape.color, fillAlpha)}
              stroke={hexToRgba(shape.color, strokeAlpha)}
              strokeWidth={isFocused ? 1.8 : 1.1}
              style={{
                transition: "fill 180ms ease, stroke 180ms ease",
                mixBlendMode: isDarkTheme ? "screen" : "multiply",
              }}
            />
            <text
              x={shape.labelPos.x}
              y={shape.labelPos.y}
              textAnchor="middle"
              fill={getReadableAccentColor(shape.color, isDarkTheme)}
              fillOpacity={textAlpha}
              fontSize={11}
              fontWeight={600}
              style={{
                paintOrder: "stroke",
                stroke: "var(--background)",
                strokeWidth: 3,
                strokeLinejoin: "round",
              }}
            >
              {shape.label} · {shape.nodeCount}
            </text>
          </g>
        )
      })}
    </svg>
  )
}
