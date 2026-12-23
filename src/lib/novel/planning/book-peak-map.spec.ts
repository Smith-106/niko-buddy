// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { describe, expect, it } from "vitest"
import {
  buildBookPeakMapSeries,
  OUTLINE_VOLUME_PEAK_TIERS,
  validateVolumePeakFields,
} from "./book-peak-map"
import {
  computeOutlineModelDigest,
  OUTLINE_MODEL_SCHEMA_VERSION,
  outlineChapterId,
  outlineModelContentKey,
  validateOutlineModel,
  type OutlineModel,
} from "./outline-model"

function makeChapter(volume: number, chapter: number, title: string) {
  return {
    id: outlineChapterId(volume, chapter),
    volume,
    chapter,
    title,
    pov: "林渊",
    arc: "主线",
    entities: ["林渊"],
    foreshadow: { plant: [], payoff: [] },
    constraints: [],
    prose: { goal: "推进剧情", scenes: ["开场"], emotion: "紧张" },
    updatedAt: "2026-12-23",
  }
}

describe("book-peak-map (W2-4)", () => {
  it("keeps outlineModelContentKey and SHA-256 digest 100% byte-identical when peak fields are omitted", async () => {
    const legacyModel: OutlineModel = {
      schemaVersion: OUTLINE_MODEL_SCHEMA_VERSION,
      updatedAt: "2026-12-23",
      volumes: [
        {
          number: 1,
          title: "起卷",
          arc: "初入江湖",
          chapters: [makeChapter(1, 1, "第一章")],
        },
      ],
    }
    const key = outlineModelContentKey(legacyModel)
    expect(key).not.toContain("peakTier")
    expect(key).not.toContain("peakIntensity")
    expect(key).not.toContain("peakClimaxEvent")
    const digestA = await computeOutlineModelDigest(legacyModel)

    const withExplicitUndefined: OutlineModel = {
      ...legacyModel,
      volumes: [
        {
          ...legacyModel.volumes[0]!,
          peakTier: undefined,
          peakIntensity: undefined,
          peakClimaxEvent: undefined,
        },
      ],
    }
    expect(outlineModelContentKey(withExplicitUndefined)).toBe(key)
    expect(await computeOutlineModelDigest(withExplicitUndefined)).toBe(digestA)

    const withPeak: OutlineModel = {
      ...legacyModel,
      volumes: [
        {
          ...legacyModel.volumes[0]!,
          peakTier: "climax",
          peakIntensity: 88,
          peakClimaxEvent: "宗门大比决战",
        },
      ],
    }
    expect(outlineModelContentKey(withPeak)).toContain("peakIntensity")
    expect(await computeOutlineModelDigest(withPeak)).not.toBe(digestA)
    expect(validateOutlineModel(withPeak).ok).toBe(true)
  })

  it("validates optional volume peak fields strictly without crashing", () => {
    expect(OUTLINE_VOLUME_PEAK_TIERS).toEqual(["setup", "rising", "climax", "finale"])
    expect(validateVolumePeakFields({}, "卷 1")).toEqual([])
    expect(
      validateVolumePeakFields(
        { peakTier: "rising", peakIntensity: 65, peakClimaxEvent: "破阵" },
        "卷 1",
      ),
    ).toEqual([])

    const issues = validateVolumePeakFields(
      { peakTier: "invalid_tier", peakIntensity: 120, peakClimaxEvent: 42 },
      "卷 2",
    )
    expect(issues).toHaveLength(3)
    expect(issues[0]).toContain("peakTier")
    expect(issues[1]).toContain("peakIntensity")
    expect(issues[2]).toContain("peakClimaxEvent")

    expect(validateVolumePeakFields({ peakIntensity: -1 }, "卷 3")).toHaveLength(1)
    expect(validateVolumePeakFields({ peakIntensity: Number.NaN }, "卷 3")).toHaveLength(1)
    expect(validateVolumePeakFields({ peakTier: 123 }, "卷 3")).toHaveLength(1)
  })

  it("builds sorted volume peak series with deterministic fallback inference and explicit overrides", () => {
    expect(buildBookPeakMapSeries(null)).toEqual([])
    expect(buildBookPeakMapSeries(undefined)).toEqual([])
    expect(
      buildBookPeakMapSeries({ schemaVersion: 2, updatedAt: "2026-12-23", volumes: [] }),
    ).toEqual([])

    // 单卷默认推导出 climax
    const single = buildBookPeakMapSeries({
      schemaVersion: 2,
      updatedAt: "2026-12-23",
      volumes: [{ number: 1, title: "", arc: "孤卷核心", chapters: [] }],
    })
    expect(single).toHaveLength(1)
    expect(single[0]).toMatchObject({
      volumeNumber: 1,
      title: "V1",
      peakTier: "climax",
      peakIntensity: 84,
      startChapter: null,
      endChapter: null,
      peakClimaxEvent: "孤卷核心",
      isExplicit: false,
    })

    // 多卷乱序输入按卷号升序，覆盖 setup / rising / climax / finale 与显式值裁剪
    const multi = buildBookPeakMapSeries({
      schemaVersion: 2,
      updatedAt: "2026-12-23",
      volumes: [
        {
          number: 4,
          title: "终卷",
          arc: "大结局",
          peakIntensity: 130,
          chapters: [makeChapter(4, 31, "终战"), makeChapter(4, 30, "序幕")],
        },
        {
          number: 1,
          title: "起卷",
          arc: "开篇",
          chapters: [makeChapter(1, 1, "第一章"), makeChapter(1, 10, "第十章")],
        },
        {
          number: 3,
          title: "转卷",
          arc: "高潮",
          peakClimaxEvent: "天劫降临",
          chapters: [makeChapter(3, 21, "天劫")],
        },
        {
          number: 2,
          title: "承卷",
          arc: "蓄势",
          peakTier: "rising",
          peakIntensity: -5,
          chapters: [makeChapter(2, 11, "第十一章")],
        },
      ],
    })
    expect(multi.map((p) => p.volumeNumber)).toEqual([1, 2, 3, 4])
    expect(multi[0]).toMatchObject({
      peakTier: "setup",
      peakIntensity: 36,
      startChapter: 1,
      endChapter: 10,
      isExplicit: false,
    })
    expect(multi[1]).toMatchObject({
      peakTier: "rising",
      peakIntensity: 0,
      isExplicit: true,
    })
    expect(multi[2]).toMatchObject({
      peakTier: "climax",
      peakIntensity: 84,
      peakClimaxEvent: "天劫降临",
      isExplicit: true,
    })
    expect(multi[3]).toMatchObject({
      peakTier: "finale",
      peakIntensity: 100,
      startChapter: 30,
      endChapter: 31,
      isExplicit: true,
    })
  })
})
