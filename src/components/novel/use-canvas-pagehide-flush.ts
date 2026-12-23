// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * 画布视口与布局状态的 pagehide / visibilitychange(hidden) 刷盘 Hook。
 *
 * 安全红线：仅持久化画布视口坐标与缩放等纯 UI 布局状态到 `localStorage`，
 * 严禁写入章节正文、设定真源或绕过 Draft-first。
 */

import { useEffect, useRef } from "react"
import { logger, toErrorMessage } from "@/lib/utils"

export interface CanvasViewportSnapshot {
  readonly x: number
  readonly y: number
  readonly zoom: number
  readonly updatedAt?: number
}

const CANVAS_LAYOUT_KEY_PREFIX = "qmai.canvas-layout.v1:"

function isValidViewportSnapshot(value: unknown): value is CanvasViewportSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  return (
    typeof rec.x === "number"
    && Number.isFinite(rec.x)
    && typeof rec.y === "number"
    && Number.isFinite(rec.y)
    && typeof rec.zoom === "number"
    && Number.isFinite(rec.zoom)
    && rec.zoom > 0
  )
}

/** 读取已持久化的画布视口快照；不可用或数据损坏时返回 null。 */
export function loadCanvasLayoutSnapshot(canvasKey: string): CanvasViewportSnapshot | null {
  if (!canvasKey || typeof window === "undefined" || !window.localStorage) return null
  try {
    const raw = window.localStorage.getItem(`${CANVAS_LAYOUT_KEY_PREFIX}${canvasKey}`)
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw)
    if (!isValidViewportSnapshot(parsed)) return null
    return { x: parsed.x, y: parsed.y, zoom: parsed.zoom, updatedAt: parsed.updatedAt }
  } catch (err) {
    logger.warn("CanvasPagehideFlush", "loadCanvasLayoutSnapshot failed", {
      canvasKey,
      error: toErrorMessage(err),
    })
    return null
  }
}

/** 原子写入画布视口 UI 快照到 localStorage（不触碰任何正文或真源文件）。 */
function saveCanvasLayoutSnapshot(
  canvasKey: string,
  snapshot: CanvasViewportSnapshot,
): boolean {
  if (!canvasKey || !isValidViewportSnapshot(snapshot)) return false
  if (typeof window === "undefined" || !window.localStorage) return false
  try {
    const payload: CanvasViewportSnapshot = {
      x: Math.round(snapshot.x * 100) / 100,
      y: Math.round(snapshot.y * 100) / 100,
      zoom: Math.round(snapshot.zoom * 1000) / 1000,
      updatedAt: snapshot.updatedAt ?? Date.now(),
    }
    window.localStorage.setItem(`${CANVAS_LAYOUT_KEY_PREFIX}${canvasKey}`, JSON.stringify(payload))
    return true
  } catch (err) {
    logger.warn("CanvasPagehideFlush", "saveCanvasLayoutSnapshot failed", {
      canvasKey,
      error: toErrorMessage(err),
    })
    return false
  }
}

/** 监听 `pagehide`、`visibilitychange(hidden)` 与卸载事件，即时刷盘画布视口布局状态。 */
export function useCanvasPagehideFlush(
  canvasKey: string,
  getSnapshot: () => CanvasViewportSnapshot | null,
  enabled = true,
): void {
  const getSnapshotRef = useRef(getSnapshot)
  getSnapshotRef.current = getSnapshot

  useEffect(() => {
    if (!enabled || !canvasKey || typeof window === "undefined") return

    const flush = () => {
      const snapshot = getSnapshotRef.current()
      if (snapshot) saveCanvasLayoutSnapshot(canvasKey, snapshot)
    }

    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        flush()
      }
    }

    window.addEventListener("pagehide", flush)
    document.addEventListener("visibilitychange", onVisibilityChange)
    return () => {
      flush()
      window.removeEventListener("pagehide", flush)
      document.removeEventListener("visibilitychange", onVisibilityChange)
    }
  }, [canvasKey, enabled])
}
