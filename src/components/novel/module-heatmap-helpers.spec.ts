// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import type { ModuleAtlas, ModuleHeat, ModuleHit } from "@/lib/novel/tools"
import {
  buildReverseEdges,
  computeActiveLanes,
  computeNowStepInfo,
  filterAndSortLaneModules,
  formatClock,
  formatLatencySummary,
  groupAtlasByLane,
  heatBackgroundStyle,
  resolveAtlasFocusStage,
  resolveHeatmapStageLabel,
} from "./module-heatmap-helpers"

describe("module-heatmap-helpers (100% branch coverage)", () => {
  it("covers resolveAtlasFocusStage, formatClock, heatBackgroundStyle, formatLatencySummary, and resolveHeatmapStageLabel", () => {
    expect(resolveAtlasFocusStage(null)).toBeNull()
    expect(resolveAtlasFocusStage(undefined)).toBeNull()
    expect(resolveAtlasFocusStage("draft")).toBe("draft")
    expect(resolveAtlasFocusStage("knowledge")).toBe("knowledge")
    expect(resolveAtlasFocusStage("self-gate")).toBe("gate")
    expect(resolveAtlasFocusStage("unknown-stage")).toBeNull()

    expect(formatClock(new Date(2026, 0, 1, 9, 5, 3).getTime())).toBe("09:05:03")

    expect(heatBackgroundStyle(0.5, false)).toBeUndefined()
    expect(heatBackgroundStyle(-1, true)).toEqual({
      backgroundColor: "color-mix(in oklch, var(--accent) 12%, transparent)",
    })
    expect(heatBackgroundStyle(2, true)).toEqual({
      backgroundColor: "color-mix(in oklch, var(--accent) 56%, transparent)",
    })

    expect(formatLatencySummary(undefined)).toBeNull()
    expect(formatLatencySummary({ count: 0, totalMs: 100, lastAt: 1, errors: 0 } as ModuleHeat)).toBeNull()
    expect(formatLatencySummary({ count: 2, totalMs: 0, lastAt: 1, errors: 0 } as ModuleHeat)).toBeNull()
    expect(formatLatencySummary({ count: 2, totalMs: 50.4, lastAt: 1, errors: 0 } as ModuleHeat)).toEqual({
      avgMs: 25,
      totalMs: 50,
    })

    expect(resolveHeatmapStageLabel("draft", "草稿", () => "")).toBe("草稿")
    expect(resolveHeatmapStageLabel("draft", "草稿", (k) => k)).toBe("草稿")
    expect(resolveHeatmapStageLabel("draft", "草稿", () => "Drafting")).toBe("Drafting")
  })

  it("covers groupAtlasByLane, buildReverseEdges, computeActiveLanes, computeNowStepInfo, and filterAndSortLaneModules", () => {
    const atlas: ModuleAtlas = {
      generatedAt: "2026-12-23",
      stages: [
        { id: "draft", label: "草稿" },
        { id: "gate", label: "门控" },
      ],
      modules: [
        { p: "src/a.ts", s: 0, l: 100, i: [1, 99] },
        { p: "src/b.ts", s: 1, l: 200, i: [0] },
        { p: "src/orphan.ts", s: 99, l: 50, i: [] },
      ],
    } as unknown as ModuleAtlas

    const grouped = groupAtlasByLane(atlas)
    expect(grouped.get("draft")?.map((e) => e.p)).toEqual(["src/a.ts"])
    expect(grouped.get("other")?.map((e) => e.p)).toEqual(["src/orphan.ts"])

    const rev = buildReverseEdges(atlas)
    expect(rev.get("src/b.ts")).toEqual(["src/a.ts"])
    expect(rev.get("src/a.ts")).toEqual(["src/b.ts"])

    const index = new Map(atlas.modules.map((m) => [m.p, m]))
    const hits: ModuleHit[] = [
      { path: "src/missing.ts", at: 200 } as ModuleHit,
      { path: "src/orphan.ts", at: 200 } as ModuleHit,
      { path: "src/a.ts", at: 50 } as ModuleHit,
      { path: "src/a.ts", at: 150 } as ModuleHit,
      { path: "src/b.ts", at: 250 } as ModuleHit,
    ]
    const active = computeActiveLanes(hits, index, atlas.stages, 100)
    expect(active.has("draft")).toBe(true)
    expect(active.has("gate")).toBe(true)

    expect(computeNowStepInfo([], index, atlas.stages, "起点")).toBeNull()
    expect(
      computeNowStepInfo([{ path: "src/missing.ts", at: 1 } as ModuleHit], index, atlas.stages, "起点"),
    ).toBeNull()

    const singleLane = computeNowStepInfo(
      [{ path: "src/a.ts", at: 1 } as ModuleHit],
      index,
      atlas.stages,
      "起点",
    )
    expect(singleLane).toMatchObject({ label: "草稿", prevLabel: "起点", calls: 1 })

    const twoLanes = computeNowStepInfo(hits, index, atlas.stages, "起点", (_id, fb) => `L:${fb}`)
    expect(twoLanes).toMatchObject({ label: "L:门控", prevLabel: "L:草稿", calls: 1 })

    const heat = new Map<string, ModuleHeat>([
      ["src/a.ts", { count: 3, lastAt: 200, errors: 0, totalMs: 30 } as ModuleHeat],
      ["src/b.ts", { count: 3, lastAt: 50, errors: 1, totalMs: 60 } as ModuleHeat],
    ])
    expect(filterAndSortLaneModules(atlas.modules, heat, "", "all", 100).map((m) => m.p)).toEqual([
      "src/b.ts",
      "src/a.ts",
      "src/orphan.ts",
    ])
    expect(filterAndSortLaneModules(atlas.modules, heat, "src/a", "all", 100).map((m) => m.p)).toEqual(["src/a.ts"])
    expect(filterAndSortLaneModules(atlas.modules, heat, "", "active", 100).map((m) => m.p)).toEqual(["src/a.ts"])
    expect(filterAndSortLaneModules(atlas.modules, heat, "", "error", 100).map((m) => m.p)).toEqual(["src/b.ts"])
    expect(filterAndSortLaneModules(atlas.modules, heat, "", "cold", 100).map((m) => m.p)).toEqual(["src/orphan.ts"])
  })
})
