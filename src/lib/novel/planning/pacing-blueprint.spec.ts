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
    listDirectory: vi.fn(async (_dir?: string): Promise<FileNode[]> => []),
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
    const empty = createEmptyPacingBlueprintStore()
    expect(empty.schemaVersion).toBe(1)
    expect(empty.totalTargetWordRange).toEqual([1_000_000, 2_000_000])
    expect(empty.maxPeakOvershootRatio).toBe(0.15)
    expect(empty.maxZeroDeltaStreak).toBe(3)
    expect(empty.maxConsecutiveSuppression).toBe(2.5)
    expect(empty.fightCadenceInterval).toBe(20)
    expect(empty.preVolumeEndLookaheadChapters).toBe(12)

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

  it("Issue #153: FUSE-05 caps earlier volume before subsequent volume starts so later-volume bosses do not bleed into earlier volume", () => {
    const blueprint: PacingBlueprintStore = {
      ...createEmptyPacingBlueprintStore(),
      volumes: [
        { volumeNumber: 1, startChapter: 1, plannedEndChapter: 50, maxBossEncounters: 2 },
        { volumeNumber: 2, startChapter: 51, plannedEndChapter: 100, maxBossEncounters: 2 },
      ],
      chapterTelemetry: {
        "15": { chapterNumber: 15, tone: "climax", isBossEncounter: true, deltaDimensions: ["crisis"] },
        "45": { chapterNumber: 45, tone: "climax", isBossEncounter: true, deltaDimensions: ["crisis"] },
        // Chapters 60 & 70 belong to volume 2 (starts at 51)
        "60": { chapterNumber: 60, tone: "climax", isBossEncounter: true, deltaDimensions: ["crisis"] },
        "70": { chapterNumber: 70, tone: "climax", isBossEncounter: true, deltaDimensions: ["crisis"] },
      },
    }
    const report = evaluatePacingCadence({ chapterNumber: 70, volumeNumber: 1, blueprint })
    const f5 = report.fuses.find((f) => f.id === "FUSE-05")
    expect(f5?.tripped).toBe(false)
    expect(report.metrics.currentVolumeBossCount).toBe(2)
  })

  it("Issue #184 F-07: FUSE-05 includes overrun chapters past plannedEndChapter when no later volume has started", () => {
    // 1) 唯一/末卷超长至第 60 章（无后续卷），第 55/60 章 Boss 必须计入当前卷配额并触发 P0 熔断
    const singleOverrun: PacingBlueprintStore = {
      ...createEmptyPacingBlueprintStore(),
      volumes: [{ volumeNumber: 1, startChapter: 1, plannedEndChapter: 50, maxBossEncounters: 2 }],
      chapterTelemetry: {
        "15": { chapterNumber: 15, tone: "climax", isBossEncounter: true, deltaDimensions: ["crisis"] },
        "45": { chapterNumber: 45, tone: "climax", isBossEncounter: true, deltaDimensions: ["crisis"] },
        "60": { chapterNumber: 60, tone: "climax", isBossEncounter: true, deltaDimensions: ["crisis"] },
      },
    }
    const activeReport = evaluatePacingCadence({ chapterNumber: 60, blueprint: singleOverrun })
    const activeF5 = activeReport.fuses.find((f) => f.id === "FUSE-05")
    expect(activeF5?.tripped).toBe(true)
    expect(activeF5?.severity).toBe("P0")
    expect(activeReport.metrics.currentVolumeBossCount).toBe(3)
    expect(activeReport.status).toBe("red")

    // 2) 存在间隔后续卷（卷一规划 1..50，卷二从 65 起）：58 章超长区归卷一，70 章归卷二不串入卷一
    const gappedVolumes: PacingBlueprintStore = {
      ...createEmptyPacingBlueprintStore(),
      volumes: [
        { volumeNumber: 1, startChapter: 1, plannedEndChapter: 50, maxBossEncounters: 2 },
        { volumeNumber: 2, startChapter: 65, plannedEndChapter: 120, maxBossEncounters: 2 },
      ],
      chapterTelemetry: {
        "15": { chapterNumber: 15, tone: "climax", isBossEncounter: true, deltaDimensions: ["crisis"] },
        "45": { chapterNumber: 45, tone: "climax", isBossEncounter: true, deltaDimensions: ["crisis"] },
        "58": { chapterNumber: 58, tone: "climax", isBossEncounter: true, deltaDimensions: ["crisis"] },
        "70": { chapterNumber: 70, tone: "climax", isBossEncounter: true, deltaDimensions: ["crisis"] },
      },
    }
    const vol1OverrunReport = evaluatePacingCadence({ chapterNumber: 70, volumeNumber: 1, blueprint: gappedVolumes })
    expect(vol1OverrunReport.metrics.currentVolumeBossCount).toBe(3)
    expect(vol1OverrunReport.fuses.find((f) => f.id === "FUSE-05")?.tripped).toBe(true)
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

  it("Issue #111: upsertPacingBlueprint field-merges volumes by volumeNumber or id without clobbering untouched fields", async () => {
    await savePacingBlueprint("/proj", {
      ...createEmptyPacingBlueprintStore(),
      volumes: [
        {
          id: "vol-1",
          volumeNumber: 1,
          title: "第一卷·风起",
          startChapter: 1,
          plannedEndChapter: 80,
          targetWordCount: 320_000,
          maxBossEncounters: 2,
          peaks: [
            { peakId: "p1", title: "税案初露", startChapter: 10, plannedChapters: 10 },
          ],
        },
      ],
    })

    // Partial patch by volumeNumber: only update plannedEndChapter + add peak actualEndChapter
    const afterByNum = await upsertPacingBlueprint("/proj", {
      volumes: [
        {
          volumeNumber: 1,
          plannedEndChapter: 90,
          peaks: [{ peakId: "p1", actualEndChapter: 19 }],
        },
      ],
    })
    expect(afterByNum.volumes).toHaveLength(1)
    expect(afterByNum.volumes[0]).toEqual({
      id: "vol-1",
      volumeNumber: 1,
      title: "第一卷·风起",
      startChapter: 1,
      plannedEndChapter: 90,
      targetWordCount: 320_000,
      maxBossEncounters: 2,
      peaks: [
        { peakId: "p1", title: "税案初露", startChapter: 10, plannedChapters: 10, actualEndChapter: 19 },
      ],
    })

    // Partial patch by id: only update maxBossEncounters
    const afterById = await upsertPacingBlueprint("/proj", {
      volumes: [{ id: "vol-1", maxBossEncounters: 3 }],
    })
    expect(afterById.volumes[0]?.title).toBe("第一卷·风起")
    expect(afterById.volumes[0]?.plannedEndChapter).toBe(90)
    expect(afterById.volumes[0]?.targetWordCount).toBe(320_000)
    expect(afterById.volumes[0]?.maxBossEncounters).toBe(3)
    expect(afterById.volumes[0]?.peaks).toHaveLength(1)
  })

  it("Issue #111: scans QM/chapters first, excludes drafts, and filters strictly to chNum <= chapterNumber", async () => {
    await savePacingBlueprint("/proj", {
      ...createEmptyPacingBlueprintStore(),
      plannedTotalChapters: 400,
      volumes: [{ volumeNumber: 1, startChapter: 1, plannedEndChapter: 80 }],
    })
    fsMocks.listDirectory.mockImplementation(async (dir?: string): Promise<FileNode[]> => {
      if (dir === "/proj/QM/chapters") {
        return [
          { name: "第001章.md", path: "/proj/QM/chapters/第001章.md", is_dir: false },
          { name: "第002章.md", path: "/proj/QM/chapters/第002章.md", is_dir: false },
          { name: "第003章.md", path: "/proj/QM/chapters/第003章.md", is_dir: false },
          { name: "第002章-draft.md", path: "/proj/QM/chapters/第002章-draft.md", is_dir: false },
          { name: "draft.md", path: "/proj/QM/chapters/draft.md", is_dir: false },
        ]
      }
      if (dir === "/proj/wiki/chapters") {
        return [
          { name: "第001章.md", path: "/proj/wiki/chapters/第001章.md", is_dir: false },
        ]
      }
      throw new Error(`ENOENT: ${dir}`)
    })
    fsMocks.files.set("/proj/QM/chapters/第001章.md", `---\nchapter_number: 1\n---\n${"甲".repeat(3500)}`)
    fsMocks.files.set("/proj/wiki/chapters/第001章.md", `---\nchapter_number: 1\n---\n${"旧".repeat(9000)}`)
    fsMocks.files.set("/proj/QM/chapters/第002章.md", `---\nchapter_number: 2\n---\n${"乙".repeat(3500)}`)
    // Future chapter 3 with huge word count MUST NOT be included when auditing chapterNumber: 2
    fsMocks.files.set("/proj/QM/chapters/第003章.md", `---\nchapter_number: 3\n---\n${"丙".repeat(20_000)}`)
    fsMocks.files.set("/proj/QM/chapters/第002章-draft.md", `---\nchapter_number: 2\n---\n${"草".repeat(15_000)}`)

    const report = await auditProjectPacingCadence("/proj", { chapterNumber: 2 })
    expect(report.metrics.averageChapterWords).toBe(3500)
    expect(report.metrics.projectedTotalWords).toBe(1_400_000)
    expect(report.fuses.find((f) => f.id === "FUSE-06")?.tripped).toBe(false)
    expect(report.status).toBe("green")
  })

  it("Issue #111: FUSE-04 does not blindly compute gap = chapterNumber when only a single distant telemetry point exists", () => {
    const singleAtCurrent: PacingBlueprintStore = {
      ...createEmptyPacingBlueprintStore(),
      chapterTelemetry: {
        "27": { chapterNumber: 27, tone: "neutral", hasActionFight: false, deltaDimensions: ["wealth"] },
      },
    }
    const r1 = evaluatePacingCadence({ chapterNumber: 27, blueprint: singleAtCurrent })
    expect(r1.fuses.find((f) => f.id === "FUSE-04")?.tripped).toBe(false)
    expect(r1.metrics.chaptersSinceLastFight).toBeNull()

    const singleDistant: PacingBlueprintStore = {
      ...createEmptyPacingBlueprintStore(),
      chapterTelemetry: {
        "3": { chapterNumber: 3, tone: "neutral", hasActionFight: false, deltaDimensions: ["wealth"] },
      },
    }
    const r2 = evaluatePacingCadence({ chapterNumber: 30, blueprint: singleDistant })
    expect(r2.fuses.find((f) => f.id === "FUSE-04")?.tripped).toBe(false)
    expect(r2.metrics.chaptersSinceLastFight).toBeNull()

    // Complete 21-chapter telemetry with zero fights still trips FUSE-04
    const twentyOneDry: Record<string, { chapterNumber: number; tone: "neutral"; hasActionFight: false; deltaDimensions: ["wealth"] }> = {}
    for (let ch = 1; ch <= 21; ch += 1) {
      twentyOneDry[String(ch)] = { chapterNumber: ch, tone: "neutral", hasActionFight: false, deltaDimensions: ["wealth"] }
    }
    const r3 = evaluatePacingCadence({
      chapterNumber: 21,
      blueprint: { ...createEmptyPacingBlueprintStore(), chapterTelemetry: twentyOneDry },
    })
    expect(r3.fuses.find((f) => f.id === "FUSE-04")?.tripped).toBe(true)
    expect(r3.metrics.chaptersSinceLastFight).toBe(21)
  })
})
