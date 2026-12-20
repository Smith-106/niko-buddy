// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { StoryCompass, VolumeMeta } from "@/lib/novel/director"

const defaultDepMocks = vi.hoisted(() => ({
  listScopeFiles: vi.fn(async () => [] as Array<{ name: string; path: string }>),
  loadSegmentSummaries: vi.fn(async () => ({})),
  saveSegmentSummariesChecked: vi.fn(async () => true),
  recordArcSettlement: vi.fn(async () => null),
}))

vi.mock("@/lib/novel/tools", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/novel/tools")>()),
  listScopeFiles: defaultDepMocks.listScopeFiles,
}))

vi.mock("@/lib/novel/context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/novel/context")>()),
  saveSegmentSummariesChecked: defaultDepMocks.saveSegmentSummariesChecked,
}))

vi.mock("@/lib/novel/context/segment-summary", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/novel/context/segment-summary")>()),
  loadSegmentSummariesStrict: defaultDepMocks.loadSegmentSummaries,
}))

vi.mock("@/lib/novel/control-plane", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/novel/control-plane")>()),
  recordArcSettlement: defaultDepMocks.recordArcSettlement,
}))

import { runWorkflowSettleArc, type WorkflowSettleArcDeps } from "./workflow-settle-arc-tool"

function makeCompass(estimatedScale: string): StoryCompass {
  return {
    schemaVersion: 1,
    estimatedScale,
    openThreads: [],
    currentPhase: "ending",
    bookCompleted: false,
  } as unknown as StoryCompass
}

function makeDeps(overrides: Partial<WorkflowSettleArcDeps> = {}): Partial<WorkflowSettleArcDeps> {
  return {
    listChapters: async () => [],
    loadOutlineModel: async () => ({ model: null, migratedFrom: null }),
    getChapterVolumes: async () => [],
    loadSegmentSummaries: async () => ({}),
    saveSegmentSummaries: async () => true,
    recordArcSettlement: async () => null,
    loadStoryCompass: async () => makeCompass("100-120章"),
    collectCompletionChecklistInput: async (_pp, completedChapters, extra) => ({
      completedChapters,
      scaleRange: extra?.scaleRange ?? null,
      endingAnswered: extra?.endingAnswered ?? false,
      openThreads: [],
      activeForeshadowCount: 0,
      characterFatesClear: extra?.characterFatesClear ?? false,
      userExpectationMet: extra?.userExpectationMet ?? false,
    }),
    now: () => "2026-01-01T00:00:00.000Z",
    ...overrides,
  }
}

beforeEach(() => {
  defaultDepMocks.listScopeFiles.mockReset()
  defaultDepMocks.listScopeFiles.mockResolvedValue([])
  defaultDepMocks.loadSegmentSummaries.mockReset()
  defaultDepMocks.loadSegmentSummaries.mockResolvedValue({})
  defaultDepMocks.saveSegmentSummariesChecked.mockReset()
  defaultDepMocks.saveSegmentSummariesChecked.mockResolvedValue(true)
  defaultDepMocks.recordArcSettlement.mockReset()
  defaultDepMocks.recordArcSettlement.mockResolvedValue(null)
})

describe("workflow-settle-arc-tool w30 coverage branches", () => {
  it("参数冲突与空参数校验全覆盖", async () => {
    await expect(
      runWorkflowSettleArc("/proj", { arcReview: false, arcReviewNotes: "冲突说明" }, makeDeps()),
    ).rejects.toThrow("arcReview=false 与 arcReviewNotes")

    await expect(
      runWorkflowSettleArc("/proj", { arcSummaryCompleted: false, arcSummary: "弧摘要" }, makeDeps()),
    ).rejects.toThrow("arcSummaryCompleted=false 与 arcSummary")

    await expect(
      runWorkflowSettleArc("/proj", { volumeSummaryCompleted: false, volumeSummary: "卷摘要" }, makeDeps()),
    ).rejects.toThrow("volumeSummaryCompleted=false 与 volumeSummary")

    await expect(runWorkflowSettleArc("/proj", {}, makeDeps())).rejects.toThrow("至少需提供")
  })

  it("parseEstimatedScaleRange 覆盖无区间与非法区间，及无章节完本门控拒绝", async () => {
    const seenScales: Array<{ min: number; max: number } | null> = []
    for (const scaleText of ["约一百章", "50-10", "0-10"]) {
      const res = await runWorkflowSettleArc(
        "/proj",
        { bookCompleted: true },
        makeDeps({
          loadStoryCompass: async () => makeCompass(scaleText),
          collectCompletionChecklistInput: async (_pp, completedChapters, extra) => {
            const scale = extra?.scaleRange ?? null
            seenScales.push(scale)
            return {
              completedChapters,
              scaleRange: scale,
              endingAnswered: false,
              openThreads: ["未收束主线"],
              activeForeshadowCount: 1,
              characterFatesClear: false,
              userExpectationMet: false,
            }
          },
        }),
      )
      expect(res.refused).toBe(true)
      expect(res.chapterNumber).toBeNull()
    }
    expect(seenScales).toEqual([null, null, null])
  })

  it("resolveArcBoundaryMeta 与 persistSettlementSummaries 覆盖显式跳过、大纲多卷匹配、卷元数据回退与无卷弧摘要", async () => {
    const loadOutline = vi.fn(async () => ({ model: null, migratedFrom: null }))
    // 1) volumeNumber 与 arcLabel 均显式提供 -> 跳过 loadOutlineModel
    const skipLookup = await runWorkflowSettleArc(
      "/proj",
      { chapterNumber: 5, volumeNumber: 1, arcLabel: "起势弧", arcReview: true },
      makeDeps({ loadOutlineModel: loadOutline }),
    )
    expect(loadOutline).not.toHaveBeenCalled()
    expect(skipLookup.arcSettlementCompleted).toBeNull()
    expect(skipLookup.bookCompletedState).toBeNull()

    // 2) 大纲第 1 卷不含 ch10 -> continue；第 2 卷命中 ch10；分别测试已有 volumeNumber 与已有 arcLabel
    const outlineModel = {
      volumes: [
        { number: 1, arc: "卷一", chapters: [{ chapter: 1, arc: "序" }] },
        { number: 2, arc: "卷二总弧", chapters: [{ chapter: 10, arc: "破局弧" }] },
      ],
    } as unknown as NonNullable<Awaited<ReturnType<WorkflowSettleArcDeps["loadOutlineModel"]>>["model"]>

    const hasVolOnly = await runWorkflowSettleArc(
      "/proj",
      { chapterNumber: 10, volumeNumber: 9, arcReview: true },
      makeDeps({ loadOutlineModel: async () => ({ model: outlineModel, migratedFrom: null }) }),
    )
    expect(hasVolOnly.volumeNumber).toBe(9)
    expect(hasVolOnly.arcLabel).toBe("破局弧")

    const hasArcOnly = await runWorkflowSettleArc(
      "/proj",
      { chapterNumber: 10, arcLabel: "显式弧", arcReview: true },
      makeDeps({ loadOutlineModel: async () => ({ model: outlineModel, migratedFrom: null }) }),
    )
    expect(hasArcOnly.volumeNumber).toBe(2)
    expect(hasArcOnly.arcLabel).toBe("显式弧")

    // 3) getChapterVolumes 命中且已有显式 arcLabel（L180 false）
    const volMeta = {
      volumeNumber: 3,
      title: "卷三标题",
      chapterRangeStart: 11,
      chapterRangeEnd: 20,
    } as unknown as VolumeMeta
    const fromVolMeta = await runWorkflowSettleArc(
      "/proj",
      { chapterNumber: 20, arcLabel: "自定义弧", arcReview: true },
      makeDeps({ getChapterVolumes: async () => [volMeta] }),
    )
    expect(fromVolMeta.volumeNumber).toBe(3)
    expect(fromVolMeta.arcLabel).toBe("自定义弧")

    // 4) arcSummary 写入时有 arcLabel 但 resolvedVolume === undefined（L221 false + L546 null）
    const savedMaps: Record<string, string>[] = []
    const noVolSummary = await runWorkflowSettleArc(
      "/proj",
      { chapterNumber: 7, arcLabel: "孤弧", arcSummary: "本弧总结" },
      makeDeps({
        saveSegmentSummaries: async (_pp, next) => {
          savedMaps.push(next)
          return true
        },
      }),
    )
    expect(noVolSummary.volumeNumber).toBeNull()
    expect(savedMaps[0]?.["arc:孤弧"]).toBe("本弧总结")
    expect(savedMaps[0]?.["chapter:7"]).toBe("本弧总结")
  })

  it("覆盖默认依赖注入回退（listChapters/loadSegmentSummaries/saveSegmentSummaries/recordArcSettlement）与 bookCompleted=false 无章无卷", async () => {
    // 仅覆写 loadOutlineModel / getChapterVolumes / now，让其余 4 个默认依赖命中 ?? 右侧
    defaultDepMocks.listScopeFiles.mockResolvedValueOnce([])
    const bookFalse = await runWorkflowSettleArc(
      "/proj",
      { bookCompleted: false },
      {
        loadOutlineModel: async () => ({ model: null, migratedFrom: null }),
        getChapterVolumes: async () => [],
        now: () => "2026-01-01T00:00:00.000Z",
      },
    )
    expect(bookFalse.settlementKey).toBe("book:complete")
    expect(bookFalse.chapterNumber).toBeNull()
    expect(bookFalse.volumeNumber).toBeNull()
    expect(bookFalse.statusJsonUpdated).toBe(false)
    expect(defaultDepMocks.listScopeFiles).toHaveBeenCalledWith("/proj", "chapters")
    expect(defaultDepMocks.recordArcSettlement).toHaveBeenCalledTimes(1)

    const withDefaultSummaries = await runWorkflowSettleArc(
      "/proj",
      { chapterNumber: 3, volumeNumber: 1, arcLabel: "测试弧", arcSummary: "默认摘要持久化" },
      { now: () => "2026-01-01T00:00:00.000Z" },
    )
    expect(withDefaultSummaries.segmentSummariesUpdated).toBe(true)
    expect(defaultDepMocks.loadSegmentSummaries).toHaveBeenCalledWith("/proj")
    expect(defaultDepMocks.saveSegmentSummariesChecked).toHaveBeenCalledTimes(1)
  })
})
