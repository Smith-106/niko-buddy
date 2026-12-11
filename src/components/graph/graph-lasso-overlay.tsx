// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * Nowledge Mem (nmem) 风格套索框选覆盖层（Lasso Multi-Select）：
 * - 在套索模式下拖拽，或按住 Shift 键在画布任意处拖拽，绘制自由闭合套索路径；
 * - 松开后利用 sigma.graphToViewport + 射线法判定落入多边形的节点集，回传多选 ID 列表。
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { useSigma } from "@react-sigma/core"
import { isPointInPolygon, type Point2D } from "@/lib/graph-community-bubbles"
import { logger, toErrorMessage } from "@/lib/utils"

export interface GraphLassoOverlayProps {
  readonly active: boolean
  readonly onSelectNodes: (nodeIds: string[]) => void
}

type SigmaWithProject = ReturnType<typeof useSigma> & {
  graphToViewport?: (coords: Point2D) => Point2D
}

export function GraphLassoOverlay({ active, onSelectNodes }: GraphLassoOverlayProps) {
  const sigma = useSigma() as SigmaWithProject
  const [polygon, setPolygon] = useState<Point2D[]>([])
  const [isDrawing, setIsDrawing] = useState(false)
  const drawingRef = useRef(false)
  const pointsRef = useRef<Point2D[]>([])
  const overlayRef = useRef<HTMLDivElement | null>(null)

  const toLocalPoint = useCallback((clientX: number, clientY: number): Point2D => {
    const rect = overlayRef.current?.getBoundingClientRect()
    if (!rect) return { x: clientX, y: clientY }
    return { x: clientX - rect.left, y: clientY - rect.top }
  }, [])

  const finishLasso = useCallback(() => {
    if (!drawingRef.current) return
    drawingRef.current = false
    setIsDrawing(false)
    const poly = pointsRef.current
    pointsRef.current = []
    setPolygon([])

    if (poly.length < 3 || typeof sigma.graphToViewport !== "function") return
    try {
      const graph = sigma.getGraph()
      const matched: string[] = []
      graph.forEachNode((nodeId, attrs) => {
        const x = typeof attrs.x === "number" ? attrs.x : NaN
        const y = typeof attrs.y === "number" ? attrs.y : NaN
        if (!Number.isFinite(x) || !Number.isFinite(y)) return
        const pt = sigma.graphToViewport!({ x, y })
        if (isPointInPolygon(pt, poly)) {
          matched.push(nodeId)
        }
      })
      if (matched.length > 0) {
        onSelectNodes(matched)
      }
    } catch (err) {
      logger.warn("GraphLassoOverlay", "lasso hit test failed", { error: toErrorMessage(err) })
    }
  }, [onSelectNodes, sigma])

  useEffect(() => {
    if (!active && drawingRef.current) {
      finishLasso()
    }
  }, [active, finishLasso])

  useEffect(() => {
    if (!isDrawing) return
    const handleWindowPointerUp = () => finishLasso()
    window.addEventListener("pointerup", handleWindowPointerUp)
    return () => window.removeEventListener("pointerup", handleWindowPointerUp)
  }, [isDrawing, finishLasso])

  if (!active && !isDrawing) return null

  const pathStr =
    polygon.length >= 2
      ? `${polygon.map((p, idx) => `${idx === 0 ? "M" : "L"} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" ")} Z`
      : ""

  return (
    <div
      ref={overlayRef}
      data-testid="graph-lasso-overlay"
      className="absolute inset-0 z-[15] cursor-crosshair select-none"
      onPointerDown={(e) => {
        if (e.button !== 0) return
        e.stopPropagation()
        e.preventDefault()
        try {
          e.currentTarget.setPointerCapture?.(e.pointerId)
        } catch (err) {
          logger.warn("GraphLassoOverlay", "setPointerCapture failed", { error: toErrorMessage(err) })
        }
        drawingRef.current = true
        setIsDrawing(true)
        const pt = toLocalPoint(e.clientX, e.clientY)
        pointsRef.current = [pt]
        setPolygon([pt])
      }}
      onPointerMove={(e) => {
        if (!drawingRef.current) return
        e.stopPropagation()
        const pt = toLocalPoint(e.clientX, e.clientY)
        const prev = pointsRef.current[pointsRef.current.length - 1]
        if (prev && Math.hypot(pt.x - prev.x, pt.y - prev.y) < 4) return
        pointsRef.current = [...pointsRef.current, pt]
        setPolygon(pointsRef.current)
      }}
      onPointerUp={(e) => {
        if (!drawingRef.current) return
        e.stopPropagation()
        try {
          e.currentTarget.releasePointerCapture?.(e.pointerId)
        } catch (err) {
          logger.warn("GraphLassoOverlay", "releasePointerCapture failed", { error: toErrorMessage(err) })
        }
        finishLasso()
      }}
      onPointerCancel={() => {
        drawingRef.current = false
        setIsDrawing(false)
        pointsRef.current = []
        setPolygon([])
      }}
    >
      {pathStr && (
        <svg className="pointer-events-none h-full w-full overflow-visible" aria-hidden="true">
          <path
            d={pathStr}
            className="fill-primary/15 stroke-primary"
            strokeWidth={1.6}
            strokeDasharray="5 4"
          />
        </svg>
      )}
    </div>
  )
}
