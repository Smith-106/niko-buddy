// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { describe, expect, it, vi } from "vitest"
import type { ChapterSummaryEntry } from "../chapter/chapter-summaries"
import {
  OUTLINE_MODEL_SCHEMA_VERSION,
  outlineChapterId,
  validateOutlineModel,
  type OutlineModel,
  type OutlineModelChapter,
} from "./outline-model"
import { createEmptyStoryCompass, type StoryCompass } from "./story-compass"
import {
  auditOutlineDrift,
  evaluateOutlineDrift,
  reanchorOutline,
  type OutlineDriftDeps,
} from "./outline-drift"

function makeOutlineChapter(
  volume: number,
  chapter: number,
  title: string,
  entities: string[] = [],
  goal = "",
): OutlineModelChapter {
  return {
    id: outlineChapterId(volume, chapter),
    volume,
    chapter,
    title,
    pov: "周守业",
    arc: `arc-v${volume}`,
    entities,
    foreshadow: { plant: [], payoff: [] },
    constraints: [],
    prose: { goal: goal || title, scenes: [], emotion: "紧张" },
    updatedAt: "2026-12-29T00:00:00Z",
  }
}

function buildFourSourceSplitFixture(): {
  model: OutlineModel
  compass: StoryCompass
  committedChapters: number[]
  summaries: ChapterSummaryEntry[]
} {
  // 复现 Issue #116 活体痛点：outline-model 仅到 57 章，正文已写到 63 章，story-compass 写 Ch.64-75
  const vol1Chapters = Array.from({ length: 30 }, (_, idx) =>
    makeOutlineChapter(1, idx + 1, `卷一第${idx + 1}章事件`, ["周守业"]),
  )
  const vol2Chapters = Array.from({ length: 27 }, (_, idx) => {
    const ch = 31 + idx
    return makeOutlineChapter(
      2,
      ch,
      ch === 50 ? "盐引夜审破局" : `卷二第${ch}章事件`,
      ["周守业", "苏砚秋"],
      ch === 50 ? "周守业与苏砚秋在夜审中揭穿盐引亏空" : `推进卷二第${ch}章`,
    )
  })
  const model: OutlineModel = {
    schemaVersion: OUTLINE_MODEL_SCHEMA_VERSION,
    updatedAt: "2026-12-29T00:00:00Z",
    volumes: [
      { number: 1, title: "第一卷", arc: "起步", chapters: vol1Chapters },
      { number: 2, title: "第二卷", arc: "查账", chapters: vol2Chapters },
    ],
  }
  const compass: StoryCompass = {
    ...createEmptyStoryCompass("2026-12-29T00:00:00Z"),
    endingDirection: "以律法重构修仙界秩序",
    openThreads: ["盐引幕后主使", "北境灵矿失踪"],
    estimatedScale: "卷二 Ch.64-75",
  }
  const committedChapters = Array.from({ length: 63 }, (_, i) => i + 1)
  const summaries: ChapterSummaryEntry[] = [
    {
      chapter: 55,
      happened: "周守业与苏砚秋在夜审中揭穿盐引亏空，完成盐引夜审破局",
      stateChanges: [],
      keyReveals: ["盐引账册被篡改"],
      endingHook: "密使连夜入城",
    },
    {
      chapter: 62,
      happened: "意外触发码头劫船支线",
      stateChanges: [],
      keyReveals: [],
      endingHook: "船舱暗格开启",
    },
    {
      chapter: 63,
      happened: "连夜清点被劫灵石账目",
      stateChanges: [],
      keyReveals: [],
      endingHook: "新证人现身",
    },
  ]
  return { model, compass, committedChapters, summaries }
}

describe("outline-drift", () => {
  it("reports aligned when prose, outline-model, and story-compass match cleanly", () => {
    const model: OutlineModel = {
      schemaVersion: OUTLINE_MODEL_SCHEMA_VERSION,
      updatedAt: "2026-12-29T00:00:00Z",
      volumes: [
        {
          number: 1,
          title: "第一卷",
          arc: "启程",
          chapters: [
            makeOutlineChapter(1, 1, "青云试炼", ["林渊"], "林渊通过青云试炼"),
            makeOutlineChapter(1, 2, "入宗拜师", ["林渊"], "林渊正式入宗拜师"),
          ],
        },
      ],
    }
    const compass: StoryCompass = {
      ...createEmptyStoryCompass("2026-12-29T00:00:00Z"),
      estimatedScale: "约 1-2 章",
    }
    const report = evaluateOutlineDrift({
      committedChapters: [1, 2],
      summaries: [
        { chapter: 1, happened: "林渊通过青云试炼", stateChanges: [], keyReveals: [], endingHook: "" },
        { chapter: 2, happened: "林渊正式入宗拜师", stateChanges: [], keyReveals: [], endingHook: "" },
      ],
      model,
      compass,
    })

    expect(report.severity).toBe("aligned")
    expect(report.chapterOffsetDrift).toBe(0)
    expect(report.volumeBoundaryConflicts).toHaveLength(0)
    expect(report.missedMilestones).toHaveLength(0)
    expect(report.unplannedBranches).toHaveLength(0)
  })

  it("detects >3 chapter drift, four-source boundary conflicts, delayed milestones, and unplanned branches", async () => {
    const fixture = buildFourSourceSplitFixture()
    const deps: OutlineDriftDeps = {
      discoverChapters: async () =>
        fixture.committedChapters.map((n) => ({
          name: `ch${n}.md`,
          path: `/book/QM/chapters/ch${n}.md`,
          dirPriority: 0,
          byName: n,
        })),
      loadSummaries: async () => ({ entries: fixture.summaries }),
      loadOutline: async () => ({ model: fixture.model }),
      loadCompass: async () => fixture.compass,
    }

    const report = await auditOutlineDrift("/book", { driftThresholdChapters: 3 }, deps)

    expect(report.severity).toBe("major_drift")
    expect(report.chapterOffsetDrift).toBeGreaterThanOrEqual(6)
    expect(report.latestCommittedChapter).toBe(63)
    expect(report.maxPlannedChapter).toBe(57)

    const delayed = report.milestoneAlignments.find((m) => m.milestoneId === "v02c050")
    expect(delayed?.actualChapter).toBe(55)
    expect(delayed?.offsetChapters).toBe(5)
    expect(delayed?.status).toBe("delayed")

    expect(report.volumeBoundaryConflicts.some((c) => c.code === "prose_exceeds_outline")).toBe(true)
    expect(report.volumeBoundaryConflicts.some((c) => c.code === "compass_scale_mismatch")).toBe(true)
    expect(report.unplannedBranches.map((b) => b.chapter)).toEqual(expect.arrayContaining([62, 63]))
  })
})

describe("outline-drift reanchorOutline", () => {
  it("previews conflict-free reanchor plan on dryRun=true without writing, and persists atomically on dryRun=false", async () => {
    const fixture = buildFourSourceSplitFixture()
    const saveOutline = vi.fn(async () => undefined)
    const saveCompass = vi.fn(async () => undefined)

    const deps: OutlineDriftDeps = {
      discoverChapters: async () =>
        fixture.committedChapters.map((n) => ({
          name: `ch${n}.md`,
          path: `/book/QM/chapters/ch${n}.md`,
          dirPriority: 0,
          byName: n,
        })),
      loadSummaries: async () => ({ entries: fixture.summaries }),
      loadOutline: async () => ({ model: fixture.model }),
      saveOutline,
      loadCompass: async () => fixture.compass,
      saveCompass,
    }

    // 默认 dryRun=true 不写盘
    const preview = await reanchorOutline("/book", { now: "2026-12-29T02:00:00Z" }, deps)
    expect(preview.dryRun).toBe(true)
    expect(preview.applied).toBe(false)
    expect(saveOutline).not.toHaveBeenCalled()
    expect(saveCompass).not.toHaveBeenCalled()
    expect(preview.diffPreview.volumeBoundaryConflictsAfter).toBe(0)
    expect(preview.diffPreview.after.maxPlannedChapter).toBeGreaterThanOrEqual(63)
    expect(preview.diffPreview.changes.length).toBeGreaterThan(0)

    // dryRun=false 原子落盘且结果通过 validateOutlineModel 且自定义覆盖生效
    const applied = await reanchorOutline(
      "/book",
      {
        dryRun: false,
        customMilestoneOverrides: [{ milestoneId: "v02c050", targetChapter: 55 }],
        now: "2026-12-29T02:05:00Z",
      },
      deps,
    )
    expect(applied.dryRun).toBe(false)
    expect(applied.applied).toBe(true)
    expect(saveOutline).toHaveBeenCalledTimes(1)
    expect(saveCompass).toHaveBeenCalledTimes(1)
    expect(applied.diffPreview.volumeBoundaryConflictsAfter).toBe(0)
    expect(applied.updatedModel).not.toBeNull()
    expect(validateOutlineModel(applied.updatedModel!).ok).toBe(true)

    const shiftedMs = applied.updatedModel!.volumes[1].chapters.find(
      (c) => c.title === "盐引夜审破局",
    )
    expect(shiftedMs?.chapter).toBe(55)
  })

  it("eliminates overlapping and gapped volume boundaries after reanchor", async () => {
    const brokenModel: OutlineModel = {
      schemaVersion: OUTLINE_MODEL_SCHEMA_VERSION,
      updatedAt: "2026-12-29T00:00:00Z",
      volumes: [
        {
          number: 1,
          title: "卷一",
          arc: "A",
          chapters: [
            makeOutlineChapter(1, 1, "一"),
            makeOutlineChapter(1, 2, "二"),
            makeOutlineChapter(1, 3, "三"),
          ],
        },
        {
          number: 2,
          title: "卷二",
          arc: "B",
          chapters: [
            makeOutlineChapter(2, 2, "重叠章"),
            makeOutlineChapter(2, 3, "后续章"),
          ],
        },
        {
          number: 3,
          title: "卷三",
          arc: "C",
          chapters: [makeOutlineChapter(3, 10, "断层章")],
        },
      ],
    }

    const compass: StoryCompass = {
      ...createEmptyStoryCompass("2026-12-29T00:00:00Z"),
      finalVolumeDeclared: true,
      finalVolumeNumber: 2,
      estimatedScale: "预计 1-2 卷（约 1-4 章）",
    }

    const deps: OutlineDriftDeps = {
      discoverChapters: async () => [],
      loadSummaries: async () => ({ entries: [] }),
      loadOutline: async () => ({ model: brokenModel }),
      saveOutline: async () => undefined,
      loadCompass: async () => compass,
      saveCompass: async () => undefined,
    }

    const result = await reanchorOutline("/book", { dryRun: true, now: "2026-12-29T03:00:00Z" }, deps)
    expect(result.driftReportBefore.volumeBoundaryConflicts.length).toBeGreaterThanOrEqual(3)
    expect(result.diffPreview.volumeBoundaryConflictsAfter).toBe(0)
    expect(result.updatedCompass.finalVolumeNumber).toBe(3)
    expect(result.updatedModel?.volumes.map((v) => v.chapters.map((c) => c.chapter))).toEqual([
      [1, 2, 3],
      [4, 5],
      [6],
    ])
  })

  it("fails closed without writing when outline-model.json returns a load error", async () => {
    const saveOutline = vi.fn(async () => undefined)
    const saveCompass = vi.fn(async () => undefined)
    const deps: OutlineDriftDeps = {
      discoverChapters: async () => [],
      loadSummaries: async () => ({ entries: [] }),
      loadOutline: async () => ({ model: null, error: "JSON parse error in outline-model.json" }),
      saveOutline,
      loadCompass: async () => createEmptyStoryCompass("2026-12-29T00:00:00Z"),
      saveCompass,
    }

    await expect(auditOutlineDrift("/book", {}, deps)).rejects.toThrow(/fail-closed/)
    await expect(reanchorOutline("/book", { dryRun: false }, deps)).rejects.toThrow(/fail-closed/)
    expect(saveOutline).not.toHaveBeenCalled()
    expect(saveCompass).not.toHaveBeenCalled()
  })

  it("Issue #150: saveCompass 失败时自动回滚 outline-model.json 至旧快照", async () => {
    const fixture = buildFourSourceSplitFixture()
    const discovered = fixture.committedChapters.map((n) => ({
      name: `ch${n}.md`,
      path: `/book/QM/chapters/ch${n}.md`,
      dirPriority: 0,
      byName: n,
    }))
    const savedModels: OutlineModel[] = []
    const deps: OutlineDriftDeps = {
      discoverChapters: async () => discovered,
      loadSummaries: async () => ({ entries: fixture.summaries }),
      loadOutline: async () => ({ model: fixture.model }),
      saveOutline: async (_pp, next) => {
        savedModels.push(next)
      },
      loadCompass: async () => fixture.compass,
      saveCompass: async () => {
        throw new Error("ENOSPC: disk full while writing story-compass.json")
      },
    }

    await expect(
      reanchorOutline("/book", { dryRun: false, now: "2026-12-29T04:00:00Z" }, deps),
    ).rejects.toThrow(/ENOSPC/)

    // 第 1 次写入新模型，第 2 次自动回滚为原始 fixture.model
    expect(savedModels).toHaveLength(2)
    expect(savedModels[1]).toEqual(fixture.model)
  })

  it("Issue #150: loadSummaries 损坏/非 ENOENT 时 fail-closed，且空摘要不再把已写章节里程碑误报为 aligned", async () => {
    const fixture = buildFourSourceSplitFixture()
    const discovered = fixture.committedChapters.map((n) => ({
      name: `ch${n}.md`,
      path: `/book/QM/chapters/ch${n}.md`,
      dirPriority: 0,
      byName: n,
    }))
    const saveOutline = vi.fn(async () => undefined)
    const saveCompass = vi.fn(async () => undefined)

    // 1) 非 ENOENT 损坏错误：auditOutlineDrift 与 reanchorOutline 均 fail-closed
    const corruptDeps: OutlineDriftDeps = {
      discoverChapters: async () => discovered,
      loadSummaries: async () => {
        throw new SyntaxError("Unexpected token } in chapter-summaries.json")
      },
      loadOutline: async () => ({ model: fixture.model }),
      saveOutline,
      loadCompass: async () => fixture.compass,
      saveCompass,
    }
    await expect(auditOutlineDrift("/book", {}, corruptDeps)).rejects.toThrow(/fail-closed/)
    await expect(reanchorOutline("/book", { dryRun: false }, corruptDeps)).rejects.toThrow(/fail-closed/)
    expect(saveOutline).not.toHaveBeenCalled()
    expect(saveCompass).not.toHaveBeenCalled()

    // 2) ENOENT 降级为空摘要：已写范围内的里程碑不得误报为 aligned（应为 missed）
    const enoentDeps: OutlineDriftDeps = {
      discoverChapters: async () => discovered,
      loadSummaries: async () => {
        throw Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" })
      },
      loadOutline: async () => ({ model: fixture.model }),
      saveOutline,
      loadCompass: async () => fixture.compass,
      saveCompass,
    }
    const report = await auditOutlineDrift("/book", {}, enoentDeps)
    expect(report.milestoneAlignments.length).toBeGreaterThan(0)
    expect(report.milestoneAlignments.every((m) => m.status === "missed")).toBe(true)
  })

  it("Issue #150: 支持单数规模表达式（如“预计 450 章”）且不误匹配“第 N 章”；reanchorOutline(dryRun=false) 强制校验 planning 租约", async () => {
    const fixture = buildFourSourceSplitFixture()
    const discovered = fixture.committedChapters.map((n) => ({
      name: `ch${n}.md`,
      path: `/book/QM/chapters/ch${n}.md`,
      dirPriority: 0,
      byName: n,
    }))
    const singleScaleReport = evaluateOutlineDrift({
      committedChapters: fixture.committedChapters,
      model: fixture.model,
      compass: { ...fixture.compass, estimatedScale: "预计 450 章" },
      summaries: fixture.summaries,
    })
    expect(
      singleScaleReport.volumeBoundaryConflicts.some(
        (c) => c.code === "compass_scale_mismatch" && c.message.includes("450"),
      ),
    ).toBe(true)

    const chapterRefReport = evaluateOutlineDrift({
      committedChapters: Array.from({ length: 57 }, (_, i) => i + 1),
      model: fixture.model,
      compass: { ...fixture.compass, estimatedScale: "推进至第 45 章前夕" },
      summaries: fixture.summaries,
    })
    expect(
      chapterRefReport.volumeBoundaryConflicts.some((c) => c.code === "compass_scale_mismatch"),
    ).toBe(false)

    // planning 租约被占用时，dryRun=false 被 LEASE_CONFLICT 阻断且不落盘，dryRun=true 允许预览
    const saveOutline = vi.fn(async () => undefined)
    const saveCompass = vi.fn(async () => undefined)
    const leasedDeps: OutlineDriftDeps = {
      discoverChapters: async () => discovered,
      loadSummaries: async () => ({ entries: fixture.summaries }),
      loadOutline: async () => ({ model: fixture.model }),
      saveOutline,
      loadCompass: async () => fixture.compass,
      saveCompass,
      assertLease: async (_pp, input) => ({
        ok: false,
        code: "LEASE_CONFLICT",
        resource: input.resource,
        activeLease: {
          resource: input.resource,
          holder: "architect-other",
          etag: "etag-other",
          acquiredAt: 1,
          renewedAt: 1,
          expiresAt: 9_999_999_999_999,
          revision: 1,
        },
      }),
    }

    const preview = await reanchorOutline("/book", { dryRun: true }, leasedDeps)
    expect(preview.applied).toBe(false)
    await expect(reanchorOutline("/book", { dryRun: false }, leasedDeps)).rejects.toThrow("LEASE_CONFLICT")
    expect(saveOutline).not.toHaveBeenCalled()
    expect(saveCompass).not.toHaveBeenCalled()
  })
})
