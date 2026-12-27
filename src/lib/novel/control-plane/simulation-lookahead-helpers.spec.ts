// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import type { StoryFramework } from "../story-simulation/types"
import {
  DEFAULT_SIMULATION_LOOKAHEAD_THRESHOLD,
  evaluateSimulationLookahead,
} from "./simulation-lookahead-helpers"

function makeFw(overrides: Partial<StoryFramework> & { id: string; title: string }): StoryFramework {
  return {
    premise: "p",
    targetWords: 3000,
    simulationMode: "event-driven",
    sourceChapters: 10,
    nodes: [],
    createdAt: "2026-12-27T00:00:00Z",
    ...overrides,
  }
}

describe("simulation-lookahead-helpers", () => {
  it("extracts max chapter from explicit titles/ids and falls back to node index", () => {
    expect(
      evaluateSimulationLookahead({ frameworks: [], latestFormalChapter: 0 }).maxSimulationCardChapter,
    ).toBeNull()
    expect(
      evaluateSimulationLookahead({
        frameworks: [
          makeFw({
            id: "fw-ch015",
            title: "第12章-破局",
            nodes: [
              { index: 1, title: "ch018 夜谈", coreConflict: "", causeFromPrev: "", characters: [] } as never,
              { index: 1, title: "ch010 回顾", coreConflict: "", causeFromPrev: "", characters: [] } as never,
            ],
          }),
        ],
        latestFormalChapter: 0,
      }).maxSimulationCardChapter,
    ).toBe(18)

    expect(
      evaluateSimulationLookahead({
        frameworks: [
          makeFw({
            id: "fw-generic",
            title: "主线推演",
            nodes: [
              { index: 14, title: "节点甲", coreConflict: "", causeFromPrev: "", characters: [] } as never,
              { index: 5, title: "节点乙", coreConflict: "", causeFromPrev: "", characters: [] } as never,
            ],
          }),
        ],
        latestFormalChapter: 0,
      }).maxSimulationCardChapter,
    ).toBe(14)

    expect(
      evaluateSimulationLookahead({
        frameworks: [
          makeFw({
            id: "fw-none",
            title: "无编号标题",
            shortTitle: "第09章",
            nodes: [{ index: 0, title: "ch0 无效编号", coreConflict: "", causeFromPrev: "", characters: [] } as never],
          }),
          {
            ...makeFw({ id: "fw-empty-nodes", title: "无节点框架" }),
            nodes: undefined as never,
          },
        ],
        latestFormalChapter: 0,
      }).maxSimulationCardChapter,
    ).toBe(9)
  })

  it("sets lookaheadSaturated=true only when lead exceeds threshold (default 10)", () => {
    expect(DEFAULT_SIMULATION_LOOKAHEAD_THRESHOLD).toBe(10)

    const atLimit = evaluateSimulationLookahead({
      frameworks: [makeFw({ id: "fw-1", title: "第20章作战卡" })],
      latestFormalChapter: 10,
    })
    expect(atLimit.leadChapters).toBe(10)
    expect(atLimit.lookaheadSaturated).toBe(false)
    expect(atLimit.warning).toBeNull()

    const overLimit = evaluateSimulationLookahead({
      frameworks: [makeFw({ id: "fw-2", title: "第21章作战卡" })],
      latestFormalChapter: 10,
    })
    expect(overLimit.leadChapters).toBe(11)
    expect(overLimit.lookaheadSaturated).toBe(true)
    expect(overLimit.warning).toContain("暂停超前造卡")

    const invalidThreshold = evaluateSimulationLookahead({
      frameworks: [makeFw({ id: "fw-3", title: "第20章作战卡" })],
      latestFormalChapter: 10,
      threshold: -1,
    })
    expect(invalidThreshold.threshold).toBe(10)
    expect(invalidThreshold.lookaheadSaturated).toBe(false)

    const customThreshold = evaluateSimulationLookahead({
      frameworks: [makeFw({ id: "fw-4", title: "第16章作战卡" })],
      latestFormalChapter: 10,
      threshold: 5,
    })
    expect(customThreshold.lookaheadSaturated).toBe(true)
  })
})
