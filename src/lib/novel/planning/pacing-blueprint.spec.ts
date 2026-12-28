// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { FileNode } from "@/types/wiki"

const fsMocks = vi.hoisted(() => {
  const files = new Map<string, string>()
  return {
    files,
    createDirectory: vi.fn(async () => {}),
    readFile: vi.fn(async (p: string) => {
      const val = files.get(p)
      if (val === undefined) throw new Error(`ENOENT: no such file ${p}`)
      return val
    }),
    writeFileAtomic: vi.fn(async (p: string, contents: string) => {
      files.set(p, contents)
    }),
    listDirectory: vi.fn(async (): Promise<FileNode[]> => []),
  }
})

vi.mock("@/commands/fs", () => ({
  createDirectory: fsMocks.createDirectory,
  readFile: fsMocks.readFile,
  writeFileAtomic: fsMocks.writeFileAtomic,
  listDirectory: fsMocks.listDirectory,
}))

import { __resetLocksForTest } from "../novel-locks"
import {
  DEFAULT_FIGHT_CADENCE_INTERVAL,
  DEFAULT_MAX_CONSECUTIVE_SUPPRESSION,
  DEFAULT_MAX_PEAK_OVERSHOOT_RATIO,
  DEFAULT_MAX_ZERO_DELTA_STREAK,
  DEFAULT_PRE_VOLUME_END_LOOKAHEAD,
  PACING_BLUEPRINT_FILE,
  PACING_BLUEPRINT_SCHEMA_VERSION,
  auditProjectPacingCadence,
  createEmptyPacingBlueprintStore,
  evaluatePacingCadence,
  formatPacingCadencePromptDigest,
  loadPacingBlueprint,
  savePacingBlueprint,
  upsertPacingBlueprint,
  type PacingBlueprintStore,
} from "./pacing-blueprint"

describe("pacing-blueprint", () => {
  beforeEach(() => {
    fsMocks.files.clear()
    fsMocks.createDirectory.mockClear()
    fsMocks.readFile.mockClear()
    fsMocks.writeFileAtomic.mockClear()
    fsMocks.listDirectory.mockReset()
    fsMocks.listDirectory.mockResolvedValue([])
    __resetLocksForTest()
  })

  it("creates default empty store and persists atomically via save/load/upsert", async () => {
    expect(PACING_BLUEPRINT_FILE).toBe(".novel/pacing-blueprint.json")
    const empty = createEmptyPacingBlueprintStore()
    expect(empty.schemaVersion).toBe(PACING_BLUEPRINT_SCHEMA_VERSION)
    expect(empty.totalTargetWordRange).toEqual([1_000_000, 2_000_000])
    expect(empty.maxPeakOvershootRatio).toBe(DEFAULT_MAX_PEAK_OVERSHOOT_RATIO)
    expect(empty.maxZeroDeltaStreak).toBe(DEFAULT_MAX_ZERO_DELTA_STREAK)
    expect(empty.maxConsecutiveSuppression).toBe(DEFAULT_MAX_CONSECUTIVE_SUPPRESSION)
    expect(empty.fightCadenceInterval).toBe(DEFAULT_FIGHT_CADENCE_INTERVAL)
    expect(empty.preVolumeEndLookaheadChapters).toBe(DEFAULT_PRE_VOLUME_END_LOOKAHEAD)

    // Missing file loads default empty store
    const initial = await loadPacingBlueprint("/proj")
    expect(initial.volumes).toEqual([])

    // savePacingBlueprint writes atomically to .novel/pacing-blueprint.json
    await savePacingBlueprint("/proj", {
      ...initial,
      plannedTotalChapters: 400,
      volumes: [{ volumeNumber: 1, title: "第一卷", startChapter: 1, plannedEndChapter: 80 }],
    })
    expect(fsMocks.createDirectory).toHaveBeenCalledWith("/proj/.novel")
    expect(fsMocks.writeFileAtomic).toHaveBeenCalledWith(
      "/proj/.novel/pacing-blueprint.json",
      expect.any(String),
    )

    // upsert merges volumes and chapterTelemetry without wiping existing keys
    await upsertPacingBlueprint("/proj", {
      volumes: [{ volumeNumber: 2, title: "第二卷", startChapter: 81, plannedEndChapter: 160 }],
      chapterTelemetry: {
        "1": { chapterNumber: 1, wordCount: 4000, tone: "release", deltaDimensions: ["wealth"] },
      },
    })
    const merged = await upsertPacingBlueprint("/proj", {
      chapterTelemetry: {
        "1": { chapterNumber: 1, hasActionFight: true },
        "2": { chapterNumber: 2, wordCount: 4200, tone: "neutral", deltaDimensions: ["foreshadow"] },
      },
    })
    expect(merged.volumes.map((v) => v.volumeNumber)).toEqual([1, 2])
    expect(merged.chapterTelemetry["1"]).toMatchObject({
      chapterNumber: 1,
      wordCount: 4000,
      tone: "release",
      hasActionFight: true,
      deltaDimensions: ["wealth"],
    })
    expect(merged.chapterTelemetry["2"]?.wordCount).toBe(4200)
    expect(merged.updatedAt).not.toBe("")

    // merge: false replaces cleanly
    const replaced = await upsertPacingBlueprint(
      "/proj",
      { plannedTotalChapters: 500, volumes: [] },
      { merge: false },
    )
    expect(replaced.plannedTotalChapters).toBe(500)
    expect(replaced.volumes).toEqual([])
    expect(replaced.chapterTelemetry).toEqual({})
  })

  it("serializes concurrent upserts via withProjectLock without losing updates", async () => {
    await Promise.all([
      upsertPacingBlueprint("/proj", {
        chapterTelemetry: { "1": { chapterNumber: 1, wordCount: 3500, deltaDimensions: ["cultivation"] } },
      }),
      upsertPacingBlueprint("/proj", {
        chapterTelemetry: { "2": { chapterNumber: 2, wordCount: 3600, deltaDimensions: ["wealth"] } },
      }),
      upsertPacingBlueprint("/proj", {
        chapterTelemetry: { "3": { chapterNumber: 3, wordCount: 3700, deltaDimensions: ["faction"] } },
      }),
    ])
    const final = await loadPacingBlueprint("/proj")
    expect(Object.keys(final.chapterTelemetry).sort()).toEqual(["1", "2", "3"])
  })

  it("throws fail-closed when .novel/pacing-blueprint.json is corrupted", async () => {
    fsMocks.files.set("/proj/.novel/pacing-blueprint.json", "{ broken json")
    await expect(loadPacingBlueprint("/proj")).rejects.toThrow(/Failed to parse pacing-blueprint\.json/)
  })

  it("evaluates FUSE-01 (peak chapter overshoot > +15%)", () => {
    const blueprint: PacingBlueprintStore = {
      ...createEmptyPacingBlueprintStore(),
      volumes: [
        {
          volumeNumber: 1,
          startChapter: 1,
          plannedEndChapter: 60,
          peaks: [{ peakId: "p1", title: "宗门大比", startChapter: 10, plannedChapters: 10 }],
        },
      ],
    }

    // Chapter 20 => 11 chapters <= 11.5 limit => green
    const okReport = evaluatePacingCadence({ chapterNumber: 20, blueprint })
    expect(okReport.fuses.find((f) => f.id === "FUSE-01")?.tripped).toBe(false)
    expect(okReport.status).toBe("green")

    // Chapter 22 => 13 chapters > 11.5 limit => FUSE-01 tripped (P1 -> yellow)
    const overReport = evaluatePacingCadence({ chapterNumber: 22, blueprint })
    const f1 = overReport.fuses.find((f) => f.id === "FUSE-01")
    expect(f1?.tripped).toBe(true)
    expect(f1?.severity).toBe("P1")
    expect(f1?.metricValue).toBe(13)
    expect(overReport.status).toBe("yellow")

    // If post-peak telemetry explicitly settled with 2 calm neutral chapters, FUSE-01 clears
    const settledBlueprint: PacingBlueprintStore = {
      ...blueprint,
      chapterTelemetry: {
        "20": { chapterNumber: 20, tone: "neutral", deltaDimensions: ["wealth"] },
        "21": { chapterNumber: 21, tone: "neutral", deltaDimensions: ["foreshadow"] },
        "22": { chapterNumber: 22, tone: "neutral", deltaDimensions: ["faction"] },
      },
    }
    const settledReport = evaluatePacingCadence({ chapterNumber: 22, blueprint: settledBlueprint })
    expect(settledReport.fuses.find((f) => f.id === "FUSE-01")?.tripped).toBe(false)
  })

  it("evaluates FUSE-02 (3 consecutive zero-delta chapters -> P0 red)", () => {
    const blueprint: PacingBlueprintStore = {
      ...createEmptyPacingBlueprintStore(),
      chapterTelemetry: {
        "10": { chapterNumber: 10, tone: "release", deltaDimensions: ["authority"] },
        "11": { chapterNumber: 11, tone: "neutral", deltaDimensions: [] },
        "12": { chapterNumber: 12, tone: "neutral", deltaDimensions: [] },
        "13": { chapterNumber: 13, tone: "neutral" },
      },
    }
    const report = evaluatePacingCadence({ chapterNumber: 13, blueprint })
    const f2 = report.fuses.find((f) => f.id === "FUSE-02")
    expect(f2?.tripped).toBe(true)
    expect(f2?.severity).toBe("P0")
    expect(report.metrics.zeroDeltaStreak).toBe(3)
    expect(report.status).toBe("red")
  })

  it("evaluates FUSE-03 (consecutive suppression > 2.5 -> P0 red, resets on release/climax)", () => {
    const base = createEmptyPacingBlueprintStore()
    const twoSuppress: PacingBlueprintStore = {
      ...base,
      chapterTelemetry: {
        "1": { chapterNumber: 1, tone: "suppress", deltaDimensions: ["crisis"] },
        "2": { chapterNumber: 2, tone: "suppress", deltaDimensions: ["foreshadow"] },
      },
    }
    expect(evaluatePacingCadence({ chapterNumber: 2, blueprint: twoSuppress }).status).toBe("green")

    const threeSuppress: PacingBlueprintStore = {
      ...base,
      chapterTelemetry: {
        ...twoSuppress.chapterTelemetry,
        "3": { chapterNumber: 3, tone: "suppress", deltaDimensions: ["crisis"] },
      },
    }
    const redReport = evaluatePacingCadence({ chapterNumber: 3, blueprint: threeSuppress })
    expect(redReport.fuses.find((f) => f.id === "FUSE-03")?.tripped).toBe(true)
    expect(redReport.metrics.consecutiveSuppression).toBe(3)
    expect(redReport.status).toBe("red")

    const released: PacingBlueprintStore = {
      ...base,
      chapterTelemetry: {
        ...threeSuppress.chapterTelemetry,
        "4": { chapterNumber: 4, tone: "release", deltaDimensions: ["trump_card"] },
      },
    }
    const recovered = evaluatePacingCadence({ chapterNumber: 4, blueprint: released })
    expect(recovered.fuses.find((f) => f.id === "FUSE-03")?.tripped).toBe(false)
    expect(recovered.metrics.consecutiveSuppression).toBe(0)
  })

  it("evaluates FUSE-04 (action/fight cadence gap > 20 -> P1 yellow)", () => {
    const blueprint: PacingBlueprintStore = {
      ...createEmptyPacingBlueprintStore(),
      chapterTelemetry: {
        "5": { chapterNumber: 5, tone: "climax", hasActionFight: true, deltaDimensions: ["cultivation"] },
        "26": { chapterNumber: 26, tone: "release", hasActionFight: false, deltaDimensions: ["wealth"] },
      },
    }
    const report = evaluatePacingCadence({ chapterNumber: 26, blueprint })
    const f4 = report.fuses.find((f) => f.id === "FUSE-04")
    expect(f4?.tripped).toBe(true)
    expect(f4?.severity).toBe("P1")
    expect(report.metrics.chaptersSinceLastFight).toBe(21)
    expect(report.status).toBe("yellow")
  })

  it("evaluates FUSE-05 (volume core boss quota > maxBossEncounters -> P0 red)", () => {
    const blueprint: PacingBlueprintStore = {
      ...createEmptyPacingBlueprintStore(),
      volumes: [{ volumeNumber: 1, startChapter: 1, plannedEndChapter: 50, maxBossEncounters: 2 }],
      chapterTelemetry: {
        "10": { chapterNumber: 10, tone: "climax", isBossEncounter: true, deltaDimensions: ["crisis"] },
        "20": { chapterNumber: 20, tone: "climax", isBossEncounter: true, deltaDimensions: ["crisis"] },
        "30": { chapterNumber: 30, tone: "climax", isBossEncounter: true, deltaDimensions: ["crisis"] },
      },
    }
    const report = evaluatePacingCadence({ chapterNumber: 30, blueprint })
    const f5 = report.fuses.find((f) => f.id === "FUSE-05")
    expect(f5?.tripped).toBe(true)
    expect(f5?.severity).toBe("P0")
    expect(report.metrics.currentVolumeBossCount).toBe(3)
    expect(report.status).toBe("red")
  })

  it("evaluates FUSE-06 (projected total book words outside [1M, 2M])", () => {
    const blueprint: PacingBlueprintStore = {
      ...createEmptyPacingBlueprintStore(),
      plannedTotalChapters: 400,
    }

    // 400 * 3500 = 1,400,000 => green
    const healthy = evaluatePacingCadence({
      chapterNumber: 10,
      blueprint,
      observedChapterWordCounts: { 1: 3500, 2: 3500 },
    })
    expect(healthy.fuses.find((f) => f.id === "FUSE-06")?.tripped).toBe(false)
    expect(healthy.metrics.projectedTotalWords).toBe(1_400_000)

    // 400 * 1800 = 720,000 < 1,000,000 => tripped
    const tooShort = evaluatePacingCadence({
      chapterNumber: 10,
      blueprint,
      observedChapterWordCounts: { 1: 1800, 2: 1800 },
    })
    expect(tooShort.fuses.find((f) => f.id === "FUSE-06")?.tripped).toBe(true)
    expect(tooShort.status).toBe("yellow")

    // 400 * 6000 = 2,400,000 > 2,000,000 => tripped
    const tooLong = evaluatePacingCadence({
      chapterNumber: 10,
      blueprint,
      observedChapterWordCounts: { 1: 6000, 2: 6000 },
    })
    expect(tooLong.fuses.find((f) => f.id === "FUSE-06")?.tripped).toBe(true)
    expect(tooLong.status).toBe("yellow")
  })

  it("triggers proactive nextVolumeExplorationTrigger within preVolumeEndLookaheadChapters", () => {
    const blueprint: PacingBlueprintStore = {
      ...createEmptyPacingBlueprintStore(),
      preVolumeEndLookaheadChapters: 12,
      volumes: [{ volumeNumber: 1, startChapter: 1, plannedEndChapter: 80 }],
    }

    const far = evaluatePacingCadence({ chapterNumber: 60, blueprint })
    expect(far.nextVolumeExplorationTrigger.triggered).toBe(false)
    expect(far.status).toBe("green")

    const near = evaluatePacingCadence({ chapterNumber: 70, blueprint })
    expect(near.nextVolumeExplorationTrigger.triggered).toBe(true)
    expect(near.nextVolumeExplorationTrigger.currentVolume).toBe(1)
    expect(near.nextVolumeExplorationTrigger.chaptersRemaining).toBe(10)
    expect(near.nextVolumeExplorationTrigger.recommendation).toContain("第 2 卷")
    expect(near.status).toBe("yellow")
    expect(formatPacingCadencePromptDigest(near)).toContain("卷末前瞻")
  })

  it("audits project pacing cadence by combining stored blueprint and wiki/chapters word counts", async () => {
    await savePacingBlueprint("/proj", {
      ...createEmptyPacingBlueprintStore(),
      plannedTotalChapters: 500,
      volumes: [{ volumeNumber: 1, startChapter: 1, plannedEndChapter: 60 }],
      chapterTelemetry: {
        "1": { chapterNumber: 1, tone: "release", hasActionFight: true, deltaDimensions: ["cultivation"] },
      },
    })
    fsMocks.listDirectory.mockResolvedValueOnce([
      { name: "第001章.md", path: "/proj/wiki/chapters/第001章.md", is_dir: false },
      { name: "第002章.md", path: "/proj/wiki/chapters/第002章.md", is_dir: false },
    ])
    fsMocks.files.set("/proj/wiki/chapters/第001章.md", `---\nchapter_number: 1\n---\n${"字".repeat(5000)}`)
    fsMocks.files.set("/proj/wiki/chapters/第002章.md", `---\nchapter_number: 2\n---\n${"字".repeat(5000)}`)

    // 500 * 5000 = 2,500,000 > 2,000,000 => FUSE-06 tripped
    const report = await auditProjectPacingCadence("/proj")
    expect(report.chapterNumber).toBe(2)
    expect(report.metrics.averageChapterWords).toBe(5000)
    expect(report.metrics.projectedTotalWords).toBe(2_500_000)
    expect(report.fuses.find((f) => f.id === "FUSE-06")?.tripped).toBe(true)
    expect(report.status).toBe("yellow")
  })
})
