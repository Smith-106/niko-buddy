// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { describe, expect, it } from "vitest"
import {
  DEFAULT_DAILY_TARGET_WORDS,
  MAX_DAILY_TARGET_WORDS,
  MIN_DAILY_TARGET_WORDS,
  buildVolumeBurndownSeries,
  computeProductionCockpitMetrics,
  findStaleDraftArtifacts,
  type DraftArtifactEntry,
  type ProductionChapterRecord,
  type ProductionVolumeTarget,
} from "./production-cockpit"

const DAY_MS = 86_400_000
const NOW_MS = Date.parse("2026-08-20T12:00:00.000Z")

function daysAgo(days: number): number {
  return NOW_MS - days * DAY_MS
}

describe("production-cockpit (#145.1 pure local derivation)", () => {
  describe("runway days & critical/warning/healthy alerts", () => {
    it("computes runway days with default 4000 daily target and classifies alert levels", () => {
      const critical = computeProductionCockpitMetrics({
        chapters: [
          { chapterNumber: 1, words: 8_000, status: "buffered", mtimeMs: daysAgo(1) },
          // draft words must NOT inflate formal runway days
          { chapterNumber: 2, words: 20_000, status: "draft", mtimeMs: daysAgo(0) },
        ],
        nowMs: NOW_MS,
      })
      expect(critical.dailyTargetWords).toBe(DEFAULT_DAILY_TARGET_WORDS)
      expect(critical.bufferedWords).toBe(8_000)
      expect(critical.draftWords).toBe(20_000)
      expect(critical.runwayDays).toBe(2)
      expect(critical.runwayAlertLevel).toBe("critical")
      expect(critical.bufferGapWordsToHealthy).toBe(20_000)

      const warning = computeProductionCockpitMetrics({
        chapters: [{ chapterNumber: 1, words: 20_000, status: "buffered", mtimeMs: daysAgo(1) }],
        nowMs: NOW_MS,
      })
      expect(warning.runwayDays).toBe(5)
      expect(warning.runwayAlertLevel).toBe("warning")
      expect(warning.bufferGapWordsToHealthy).toBe(8_000)

      const healthy = computeProductionCockpitMetrics({
        chapters: [{ chapterNumber: 1, words: 32_000, status: "buffered", mtimeMs: daysAgo(1) }],
        nowMs: NOW_MS,
      })
      expect(healthy.runwayDays).toBe(8)
      expect(healthy.runwayAlertLevel).toBe("healthy")
      expect(healthy.bufferGapWordsToHealthy).toBe(0)
    })

    it("adjusts runway days when dailyTargetWords changes and clamps out-of-range targets", () => {
      const chapters: ProductionChapterRecord[] = [
        { chapterNumber: 1, words: 12_000, status: "buffered", mtimeMs: daysAgo(0) },
      ]

      const fast = computeProductionCockpitMetrics({
        chapters,
        dailyTargetWords: 6_000,
        nowMs: NOW_MS,
      })
      expect(fast.runwayDays).toBe(2)
      expect(fast.runwayAlertLevel).toBe("critical")

      const relaxed = computeProductionCockpitMetrics({
        chapters,
        dailyTargetWords: 1_500,
        nowMs: NOW_MS,
      })
      expect(relaxed.runwayDays).toBe(8)
      expect(relaxed.runwayAlertLevel).toBe("healthy")

      const lowClamp = computeProductionCockpitMetrics({
        chapters,
        dailyTargetWords: 10,
        nowMs: NOW_MS,
      })
      expect(lowClamp.dailyTargetWords).toBe(MIN_DAILY_TARGET_WORDS)

      const highClamp = computeProductionCockpitMetrics({
        chapters,
        dailyTargetWords: 999_999,
        nowMs: NOW_MS,
      })
      expect(highClamp.dailyTargetWords).toBe(MAX_DAILY_TARGET_WORDS)
    })
  })

  describe("daily output series zero-padding & burn rate", () => {
    it("zero-fills 7/14/30 day windows, aggregates same-day chapters, and ignores planned/out-of-window chapters", () => {
      const chapters: ProductionChapterRecord[] = [
        // Today (2 chapters same day -> 5000 words, meets 4000 target)
        { chapterNumber: 10, words: 2_600, status: "buffered", mtimeMs: daysAgo(0) },
        { chapterNumber: 11, words: 2_400, status: "draft", updatedAt: "2026-08-20T08:00:00.000Z" },
        // 2 days ago (2000 words, below 4000 target)
        { chapterNumber: 9, words: 2_000, status: "published", mtimeMs: daysAgo(2) },
        // 10 days ago (inside 14d & 30d, outside 7d)
        { chapterNumber: 8, words: 7_000, status: "published", mtimeMs: daysAgo(10) },
        // 40 days ago (outside 30d)
        { chapterNumber: 7, words: 9_000, status: "published", mtimeMs: daysAgo(40) },
        // Planned chapter must never count into output
        { chapterNumber: 12, words: 4_000, status: "planned", mtimeMs: daysAgo(0) },
      ]

      const metrics = computeProductionCockpitMetrics({
        chapters,
        dailyTargetWords: 4_000,
        windowDays: 7,
        nowMs: NOW_MS,
      })

      expect(metrics.dailySeriesByWindow[7]).toHaveLength(7)
      expect(metrics.dailySeriesByWindow[14]).toHaveLength(14)
      expect(metrics.dailySeriesByWindow[30]).toHaveLength(30)
      expect(metrics.dailySeries).toHaveLength(7)

      // 7-day window total = 5000 + 2000 = 7000 -> burn rate = 1000/day
      expect(metrics.windowTotalWords).toBe(7_000)
      expect(metrics.burnRateWordsPerDay).toBe(1_000)
      expect(metrics.burnRate7d).toBe(1_000)
      expect(metrics.activeDaysCount).toBe(2)
      expect(metrics.activeDayBurnRateWordsPerDay).toBe(3_500)
      expect(metrics.targetMetDaysCount).toBe(1)
      expect(metrics.targetAttainmentRate).toBe(0.25)

      // Zero-padded days in 7d window (5 zero days)
      const zeroDays = metrics.dailySeries.filter((pt) => pt.words === 0)
      expect(zeroDays).toHaveLength(5)
      expect(metrics.dailySeries[6]).toMatchObject({
        dateKey: "2026-08-20",
        shortLabel: "08-20",
        words: 5_000,
        chapterCount: 2,
        metTarget: true,
      })

      // 14-day window includes 10 days ago (+7000 => 14000 / 14 = 1000)
      expect(metrics.burnRate14d).toBe(1_000)
      // 30-day window total = 14000 => Math.round(14000 / 30) = 467
      expect(metrics.burnRate30d).toBe(467)
    })
  })

  describe("volume burndown series", () => {
    it("computes completion percent, remaining words, estimated days, and monotonic burndown points", () => {
      const volumes: ProductionVolumeTarget[] = [
        { volumeNumber: 1, title: "Vol 1 Awakening", targetWords: 20_000, plannedChapters: 4 },
        {
          volumeNumber: 2,
          title: "Vol 2 Ascension",
          targetWords: 10_000,
          plannedChapters: 2,
          startChapter: 5,
          endChapter: 8,
        },
      ]
      const chapters: ProductionChapterRecord[] = [
        { chapterNumber: 1, volumeNumber: 1, words: 4_000, status: "published" },
        { chapterNumber: 2, volumeNumber: 1, words: 6_000, status: "buffered" },
        { chapterNumber: 3, volumeNumber: 1, words: 3_000, status: "draft" },
        // Belongs to Vol 2 via startChapter..endChapter range
        { chapterNumber: 5, words: 6_500, status: "published" },
        { chapterNumber: 6, words: 5_000, status: "buffered" },
      ]

      const series = buildVolumeBurndownSeries({
        chapters,
        volumes,
        dailyTargetWords: 2_500,
      })

      expect(series).toHaveLength(2)

      const vol1 = series[0]!
      expect(vol1.completedWords).toBe(10_000)
      expect(vol1.draftWords).toBe(3_000)
      expect(vol1.remainingWords).toBe(10_000)
      expect(vol1.completionPercent).toBe(50)
      expect(vol1.isOverTarget).toBe(false)
      expect(vol1.estimatedDaysRemaining).toBe(4)
      expect(vol1.points).toEqual([
        {
          stepIndex: 0,
          chapterNumber: null,
          label: "Start",
          cumulativeWords: 0,
          actualRemainingWords: 20_000,
          idealRemainingWords: 20_000,
        },
        {
          stepIndex: 1,
          chapterNumber: 1,
          label: "Ch.1",
          cumulativeWords: 4_000,
          actualRemainingWords: 16_000,
          idealRemainingWords: 15_000,
        },
        {
          stepIndex: 2,
          chapterNumber: 2,
          label: "Ch.2",
          cumulativeWords: 10_000,
          actualRemainingWords: 10_000,
          idealRemainingWords: 10_000,
        },
      ])

      const vol2 = series[1]!
      expect(vol2.completedWords).toBe(11_500)
      expect(vol2.remainingWords).toBe(0)
      expect(vol2.completionPercent).toBe(100)
      expect(vol2.isOverTarget).toBe(true)
      expect(vol2.estimatedDaysRemaining).toBe(0)
    })

    it("derives default volume buckets from chapter volumeNumber when explicit volumes are omitted", () => {
      const series = buildVolumeBurndownSeries({
        chapters: [
          { chapterNumber: 1, volumeNumber: 1, words: 3_000, targetWords: 6_000, status: "published" },
          { chapterNumber: 2, volumeNumber: 1, words: 0, targetWords: 6_000, status: "planned" },
        ],
      })
      expect(series).toHaveLength(1)
      expect(series[0]?.targetWords).toBe(12_000)
      expect(series[0]?.completionPercent).toBe(25)
    })
  })

  describe("stale .qm-drafts/ read-only identification", () => {
    it("filters only unarchived .qm-drafts/ items >= threshold days and sorts by age descending", () => {
      const drafts: DraftArtifactEntry[] = [
        {
          id: "d_oldest",
          filePath: ".qm-drafts/draft_001.md",
          chapterNumber: 1,
          chapterName: "Chapter 1 Old",
          words: 3_200,
          mtimeMs: daysAgo(30),
          status: "draft",
        },
        {
          id: "d_win_path",
          filePath: "C:\\books\\demo\\.qm-drafts\\draft_002.md",
          words: 2_800,
          mtimeMs: daysAgo(15),
          status: "ready",
        },
        {
          id: "d_recent",
          filePath: ".qm-drafts/draft_recent.md",
          words: 4_000,
          mtimeMs: daysAgo(5),
          status: "draft",
        },
        {
          id: "d_archived",
          filePath: ".qm-drafts/draft_archived.md",
          words: 3_500,
          mtimeMs: daysAgo(45),
          status: "archived",
        },
        {
          id: "d_saved",
          filePath: ".qm-drafts/draft_saved.md",
          words: 3_500,
          mtimeMs: daysAgo(45),
          status: "saved",
        },
        {
          id: "d_non_draft_dir",
          filePath: "wiki/chapters/ch001.md",
          words: 3_500,
          mtimeMs: daysAgo(60),
          status: "draft",
        },
      ]

      const stale = findStaleDraftArtifacts(drafts, {
        staleThresholdDays: 14,
        nowMs: NOW_MS,
      })

      expect(stale.map((item) => item.id)).toEqual(["d_oldest", "d_win_path"])
      expect(stale[0]).toMatchObject({
        id: "d_oldest",
        fileName: "draft_001.md",
        ageDays: 30,
        words: 3_200,
      })
      expect(stale[1]).toMatchObject({
        id: "d_win_path",
        fileName: "draft_002.md",
        ageDays: 15,
      })
    })
  })
})
