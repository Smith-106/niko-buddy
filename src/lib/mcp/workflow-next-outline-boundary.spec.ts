// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import type { NovelSessionStatus } from "@/lib/novel/control-plane"
import type { OutlineModel } from "@/lib/novel/director"
import { resolveArcAndFinaleState } from "./workflow-next-outline-boundary"

function makeChapter(
  volume: number,
  chapter: number,
  arc = "主线",
): OutlineModel["volumes"][number]["chapters"][number] {
  return {
    id: `v${volume}c${chapter}`,
    volume,
    chapter,
    title: `第${chapter}章`,
    arc,
    pov: "主角",
    entities: [],
    foreshadow: { plant: [], payoff: [] },
    constraints: [],
    updatedAt: "2026-12-29T00:00:00Z",
    prose: {
      goal: `推进第${chapter}章`,
      scenes: [],
      emotion: "紧张",
    },
  }
}

function makeOutline(volumes: OutlineModel["volumes"]): OutlineModel {
  return {
    version: 1,
    bookTitle: "测试书",
    volumes,
  } as unknown as OutlineModel
}

function makeStatus(
  arcSettlementCompleted: NovelSessionStatus["arc_settlement_completed"],
): NovelSessionStatus {
  return {
    arc_settlement_completed: arcSettlementCompleted,
  } as unknown as NovelSessionStatus
}

describe("workflow-next-outline-boundary (Issue #152 回归)", () => {
  it("支持混合写法与中文数字卷区间（第89章–Ch.95 / 第89章–第95章 / 第89章-95章 / 第十二章-第二十章），避免滚动大纲过早判卷末", () => {
    const cases: Array<{ title: string; chapters: number[]; lastCompleted: number; expectedPlannedEnd: number }> = [
      { title: "第三卷（第89章–Ch.95）", chapters: [89, 90], lastCompleted: 90, expectedPlannedEnd: 95 },
      { title: "第三卷（第89章–第95章）", chapters: [89, 90], lastCompleted: 90, expectedPlannedEnd: 95 },
      { title: "第三卷（第89章-95章）", chapters: [89, 90], lastCompleted: 90, expectedPlannedEnd: 95 },
      { title: "第二卷（第十二章-第二十章）", chapters: [12, 13], lastCompleted: 13, expectedPlannedEnd: 20 },
      { title: "第二卷（第十二-二十章）", chapters: [12, 13], lastCompleted: 13, expectedPlannedEnd: 20 },
      { title: "第二卷（Ch.12-第二十章）", chapters: [12, 13], lastCompleted: 13, expectedPlannedEnd: 20 },
    ]

    for (const tc of cases) {
      const outline = makeOutline([
        {
          number: 2,
          title: tc.title,
          arc: "",
          chapters: tc.chapters.map((ch) => makeChapter(2, ch, "推进篇")),
        },
      ])
      const res = resolveArcAndFinaleState({
        lastCompletedChapter: tc.lastCompleted,
        outlineModel: outline,
        chapterVolumes: [],
        segmentSummaries: {},
        storyCompass: null,
        status: null,
      })
      expect(res.rollingOutlineTail, tc.title).toBe(true)
      expect(res.volumePlannedEndChapter, tc.title).toBe(tc.expectedPlannedEnd)
      expect(res.arcBoundary, tc.title).toBeUndefined()
    }

    // 真正到达区间末章时正常触发卷末边界
    const atEnd = resolveArcAndFinaleState({
      lastCompletedChapter: 95,
      outlineModel: makeOutline([
        {
          number: 3,
          title: "第三卷（第89章–Ch.95）",
          arc: "",
          chapters: [makeChapter(3, 89), makeChapter(3, 95)],
        },
      ]),
      chapterVolumes: [],
      segmentSummaries: {},
      storyCompass: null,
      status: null,
    })
    expect(atEnd.rollingOutlineTail).toBe(false)
    expect(atEnd.arcBoundary?.isVolumeEnd).toBe(true)
    expect(atEnd.arcBoundary?.needsNewVolume).toBe(true)
  })

  it("非章节区间（如 2025-2026年 / 第一卷-第二卷 / 第1-3名）不误判为卷章区间", () => {
    const outline = makeOutline([
      {
        number: 1,
        title: "2025-2026年 第一卷-第二卷 第1-3名",
        arc: "",
        chapters: [makeChapter(1, 1), makeChapter(1, 2)],
      },
    ])
    const res = resolveArcAndFinaleState({
      lastCompletedChapter: 2,
      outlineModel: outline,
      chapterVolumes: [],
      segmentSummaries: {},
      storyCompass: null,
      status: null,
    })
    expect(res.volumePlannedEndChapter).toBeUndefined()
    expect(res.arcBoundary?.isVolumeEnd).toBe(true)
  })

  it("卷作用域弧键 v{vol}:{arcLabel} 隔离跨卷同名弧，防止卷一「觉醒」污染卷二「觉醒」", () => {
    const outline = makeOutline([
      {
        number: 1,
        title: "第一卷",
        arc: "",
        chapters: [makeChapter(1, 1, "觉醒"), makeChapter(1, 2, "尾声")],
      },
      {
        number: 2,
        title: "第二卷",
        arc: "",
        chapters: [makeChapter(2, 3, "觉醒"), makeChapter(2, 4, "终局")],
      },
    ])

    // 卷一已结算 v1:觉醒，且残留旧全局键 arc:觉醒；推进到卷二「觉醒」末章（第 3 章）时不得被误判已结算
    const v2Unsettled = resolveArcAndFinaleState({
      lastCompletedChapter: 3,
      outlineModel: outline,
      chapterVolumes: [],
      segmentSummaries: {
        "v1:觉醒": "卷一觉醒弧总结",
        "arc:觉醒": "旧版无卷号弧总结",
      },
      storyCompass: null,
      status: makeStatus({
        "v1:觉醒": { arc_review: true, arc_summary: true },
        "arc:觉醒": { arc_review: true, arc_summary: true },
      }),
    })
    expect(v2Unsettled.arcBoundary?.isArcEnd).toBe(true)
    expect(v2Unsettled.hasArcReview).toBe(false)
    expect(v2Unsettled.hasArcSummary).toBe(false)

    // 写入卷二作用域键 v2:觉醒 后准确识别为已结算
    const v2Settled = resolveArcAndFinaleState({
      lastCompletedChapter: 3,
      outlineModel: outline,
      chapterVolumes: [],
      segmentSummaries: {
        "v2:觉醒": "卷二觉醒弧总结",
      },
      storyCompass: null,
      status: makeStatus({
        "v2:觉醒": { arc_review: true },
      }),
    })
    expect(v2Settled.hasArcReview).toBe(true)
    expect(v2Settled.hasArcSummary).toBe(true)
  })

  it("普通滚动段摘要（0/1/2）与弧结算解耦，不再错误将 hasArcSummary 置为 true", () => {
    const outline = makeOutline([
      {
        number: 1,
        title: "第一卷",
        arc: "",
        chapters: [makeChapter(1, 9, "入局篇"), makeChapter(1, 10, "入局篇")],
      },
    ])

    const onlySegmentSummary = resolveArcAndFinaleState({
      lastCompletedChapter: 10,
      outlineModel: outline,
      chapterVolumes: [],
      segmentSummaries: {
        "0": "第1-10章普通滚动段摘要",
      },
      storyCompass: null,
      status: makeStatus({
        "chapter:10": { arc_review: true },
      }),
    })
    expect(onlySegmentSummary.arcBoundary?.isVolumeEnd).toBe(true)
    expect(onlySegmentSummary.hasArcReview).toBe(true)
    expect(onlySegmentSummary.hasArcSummary).toBe(false)

    // 显式写入弧总结键（chapter:10 或 v1:入局篇）时准确返回 hasArcSummary=true
    const explicitArcSummary = resolveArcAndFinaleState({
      lastCompletedChapter: 10,
      outlineModel: outline,
      chapterVolumes: [],
      segmentSummaries: {
        "0": "第1-10章普通滚动段摘要",
        "chapter:10": "入局篇正式弧总结",
      },
      storyCompass: null,
      status: makeStatus({
        "chapter:10": { arc_review: true },
      }),
    })
    expect(explicitArcSummary.hasArcSummary).toBe(true)
  })
})
