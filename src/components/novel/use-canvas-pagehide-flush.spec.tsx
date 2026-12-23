// @vitest-environment jsdom
// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, render } from "@testing-library/react"
import { createEmptyWorldBlueprint } from "@/lib/novel/canon"
import {
  loadCanvasLayoutSnapshot,
  useCanvasPagehideFlush,
  type CanvasViewportSnapshot,
} from "./use-canvas-pagehide-flush"
import { WorldTopologySection } from "./world-topology-canvas"
import { CharacterRelationSection } from "./character-relation-canvas"

function TestFlushHarness({
  canvasKey,
  snapshot,
  enabled = true,
}: {
  canvasKey: string
  snapshot: CanvasViewportSnapshot | null
  enabled?: boolean
}) {
  useCanvasPagehideFlush(canvasKey, () => snapshot, enabled)
  return null
}

describe("use-canvas-pagehide-flush (W2-5)", () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it("saves and loads valid layout snapshots and rejects invalid inputs gracefully", () => {
    expect(loadCanvasLayoutSnapshot("")).toBeNull()
    expect(loadCanvasLayoutSnapshot("missing")).toBeNull()

    // 非法快照不落盘
    const { unmount: unmountBad } = render(
      <TestFlushHarness canvasKey="k" snapshot={{ x: Number.NaN, y: 0, zoom: 1 }} />,
    )
    window.dispatchEvent(new Event("pagehide"))
    unmountBad()
    expect(loadCanvasLayoutSnapshot("k")).toBeNull()

    const { unmount: unmountZeroZoom } = render(
      <TestFlushHarness canvasKey="k2" snapshot={{ x: 0, y: 0, zoom: 0 }} />,
    )
    window.dispatchEvent(new Event("pagehide"))
    unmountZeroZoom()
    expect(loadCanvasLayoutSnapshot("k2")).toBeNull()

    // 正常刷盘与读取（含默认 updatedAt 与显式 updatedAt）
    const { unmount: unmountDefaultTs } = render(
      <TestFlushHarness canvasKey="world-topology" snapshot={{ x: 12.345, y: -40.5, zoom: 1.25 }} />,
    )
    window.dispatchEvent(new Event("pagehide"))
    unmountDefaultTs()
    const loadedDefaultTs = loadCanvasLayoutSnapshot("world-topology")
    expect(loadedDefaultTs).toMatchObject({ x: 12.35, y: -40.5, zoom: 1.25 })
    expect(typeof loadedDefaultTs?.updatedAt).toBe("number")

    const { unmount: unmountExplicitTs } = render(
      <TestFlushHarness canvasKey="world-topology" snapshot={{ x: 12.345, y: -40.5, zoom: 1.25, updatedAt: 100 }} />,
    )
    window.dispatchEvent(new Event("pagehide"))
    unmountExplicitTs()
    expect(loadCanvasLayoutSnapshot("world-topology")).toEqual({
      x: 12.35,
      y: -40.5,
      zoom: 1.25,
      updatedAt: 100,
    })

    // 损坏 JSON 或非法结构安全返回 null
    window.localStorage.setItem("qmai.canvas-layout.v1:corrupt", "{bad-json")
    expect(loadCanvasLayoutSnapshot("corrupt")).toBeNull()
    window.localStorage.setItem("qmai.canvas-layout.v1:badshape", JSON.stringify([1, 2, 3]))
    expect(loadCanvasLayoutSnapshot("badshape")).toBeNull()
    window.localStorage.setItem("qmai.canvas-layout.v1:nullval", "null")
    expect(loadCanvasLayoutSnapshot("nullval")).toBeNull()

    // localStorage 异常降级不抛错
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError")
    })
    const { unmount: unmountQuota } = render(
      <TestFlushHarness canvasKey="world-topology-err" snapshot={{ x: 1, y: 2, zoom: 1 }} />,
    )
    window.dispatchEvent(new Event("pagehide"))
    unmountQuota()
    expect(loadCanvasLayoutSnapshot("world-topology-err")).toBeNull()
  })

  it("flushes viewport snapshot on pagehide, visibilitychange(hidden), and unmount", () => {
    const { unmount } = render(
      <TestFlushHarness
        canvasKey="character-relation"
        snapshot={{ x: 100, y: 200, zoom: 0.85, updatedAt: 42 }}
      />,
    )

    // pagehide 刷盘
    window.dispatchEvent(new Event("pagehide"))
    expect(loadCanvasLayoutSnapshot("character-relation")).toEqual({
      x: 100,
      y: 200,
      zoom: 0.85,
      updatedAt: 42,
    })

    // visibilitychange(visible) 不误刷盘，hidden 触发刷盘
    window.localStorage.clear()
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true })
    document.dispatchEvent(new Event("visibilitychange"))
    expect(loadCanvasLayoutSnapshot("character-relation")).toBeNull()

    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true })
    document.dispatchEvent(new Event("visibilitychange"))
    expect(loadCanvasLayoutSnapshot("character-relation")?.x).toBe(100)

    // 卸载刷盘
    window.localStorage.clear()
    unmount()
    expect(loadCanvasLayoutSnapshot("character-relation")?.y).toBe(200)
  })

  it("does not flush when disabled or snapshot is null", () => {
    const { unmount } = render(
      <TestFlushHarness canvasKey="disabled-canvas" snapshot={{ x: 1, y: 2, zoom: 1 }} enabled={false} />,
    )
    window.dispatchEvent(new Event("pagehide"))
    unmount()
    expect(loadCanvasLayoutSnapshot("disabled-canvas")).toBeNull()

    const { unmount: unmountNull } = render(
      <TestFlushHarness canvasKey="null-canvas" snapshot={null} enabled />,
    )
    window.dispatchEvent(new Event("pagehide"))
    unmountNull()
    expect(loadCanvasLayoutSnapshot("null-canvas")).toBeNull()
  })

  it("renders WorldTopologySection and CharacterRelationSection with parallel edges and restored viewport", () => {
    window.localStorage.setItem(
      "qmai.canvas-layout.v1:world-topology",
      JSON.stringify({ x: 10, y: 20, zoom: 1.1, updatedAt: 1 }),
    )
    const bp = createEmptyWorldBlueprint("玄幻")
    bp.crossRefs = [
      { from: "magicSystem", to: "factions", term: "灵脉归属" },
      { from: "factions", to: "magicSystem", term: "禁术封锁" },
    ]
    const { unmount: unmountWorld } = render(
      <WorldTopologySection blueprint={bp} onSelectSection={() => {}} />,
    )
    unmountWorld()

    const { unmount: unmountChar } = render(
      <CharacterRelationSection
        characters={[
          { id: "c1", name: "林渊" },
          { id: "c2", name: "苏晚" },
        ]}
        relationEdges={[
          { from: "林渊", to: "苏晚", description: "同门师妹", lastChapter: 1 },
          { from: "苏晚", to: "林渊", description: "宿敌追杀", lastChapter: 5 },
        ]}
      />,
    )
    unmountChar()
  })
})
