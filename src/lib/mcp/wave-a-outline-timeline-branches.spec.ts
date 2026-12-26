// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"

const fsState = vi.hoisted(() => ({
  files: new Map<string, string>(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: vi.fn(async (p: string) => {
      const val = fsState.files.get(p)
      if (val === undefined) {
        const err = new Error(`ENOENT: ${p}`)
        ;(err as Error & { code?: string }).code = "ENOENT"
        throw err
      }
      return val
    }),
    writeFileAtomic: vi.fn(async (p: string, content: string) => {
      fsState.files.set(p, content)
    }),
  }
})

import { runOutlineRead } from "./atomic-read-tools-outline"
import {
  classifyOutlineSources,
  groupOutlineSources,
  isArchivedOutlinePath,
} from "@/lib/novel/context/context-engine-outline-helpers"
import {
  buildOutlineParseDiagnostics,
} from "@/lib/novel/planning/outline-model-parse"
import type { OutlineModel, OutlineModelChapter } from "@/lib/novel/planning/outline-model"
import type { FileNode } from "@/types/wiki"
import { deleteTimelineEntry, upsertTimelineEntry } from "@/lib/novel/planning/timeline"

function makeChapter(overrides: Partial<OutlineModelChapter> = {}): OutlineModelChapter {
  return {
    id: "v1-c1",
    volume: 1,
    chapter: 1,
    title: "第一章",
    pov: "第三人称",
    arc: "开篇",
    entities: ["林舟"],
    constraints: ["禁现代词"],
    foreshadow: { plant: ["玉佩"], payoff: [] },
    prose: { goal: "确立冲突", scenes: ["青云山"], emotion: "紧张" },
    updatedAt: "2026-12-01",
    ...overrides,
  }
}

describe("wave-a-outline-timeline-branches", () => {
  beforeEach(() => {
    fsState.files.clear()
    vi.clearAllMocks()
  })

  it("buildOutlineParseDiagnostics handles null model, plant/payoff-only chapters, and sampleLimit truncation", () => {
    const nullDiag = buildOutlineParseDiagnostics(null)
    expect(nullDiag.modelLoaded).toBe(false)
    expect(nullDiag.warnings.length).toBeGreaterThan(0)

    const completeModel: OutlineModel = {
      schemaVersion: 2,
      updatedAt: "2026-12-01",
      volumes: [
        {
          number: 1,
          title: "第一卷",
          arc: "初入",
          chapters: [
            makeChapter({ chapter: 1, foreshadow: { plant: ["玉佩"], payoff: [] } }),
            makeChapter({ id: "v1-c2", chapter: 2, foreshadow: { plant: [], payoff: ["玉佩"] } }),
          ],
        },
      ],
    }
    const completeDiag = buildOutlineParseDiagnostics(completeModel)
    expect(completeDiag.modelLoaded).toBe(true)
    expect(completeDiag.chapterCount).toBe(2)
    expect(completeDiag.warnings).toEqual([])

    const missingModel: OutlineModel = {
      schemaVersion: 2,
      updatedAt: "2026-12-01",
      volumes: [
        {
          number: 1,
          title: "第一卷",
          arc: "初入",
          chapters: [
            makeChapter({ chapter: 1, prose: { goal: " ", scenes: [], emotion: "" }, foreshadow: { plant: [], payoff: [] }, constraints: [] }),
            makeChapter({ id: "v1-c2", chapter: 2, prose: { goal: "", scenes: [], emotion: "" }, foreshadow: { plant: [], payoff: [] }, constraints: [] }),
          ],
        },
      ],
    }
    const missingDiag = buildOutlineParseDiagnostics(missingModel, { sampleLimit: 1 })
    expect(missingDiag.missingGoalCount).toBe(2)
    expect(missingDiag.missingGoalChapters).toEqual([1])
    expect(missingDiag.missingForeshadowCount).toBe(2)
    expect(missingDiag.missingConstraintCount).toBe(2)
    expect(missingDiag.warnings).toHaveLength(3)
  })

  it("isArchivedOutlinePath, classifyOutlineSources, and groupOutlineSources cover canonical, archived, and empty cases", () => {
    expect(isArchivedOutlinePath("wiki/outlines/story-outline.md")).toBe(false)
    expect(isArchivedOutlinePath("wiki/outlines/archive/a.md")).toBe(true)
    expect(isArchivedOutlinePath("wiki/outlines/old_plan.md")).toBe(true)
    expect(isArchivedOutlinePath("wiki/outlines/ch1.md")).toBe(false)

    const mixed = classifyOutlineSources([
      { path: "wiki/outlines/ch2.md" },
      { path: "wiki/outlines/story-outline.md" },
      { path: "wiki/outlines/archive/old.md" },
    ])
    expect(mixed.primary.map((f) => f.path)).toEqual([
      "wiki/outlines/story-outline.md",
      "wiki/outlines/ch2.md",
    ])
    expect(mixed.archived).toHaveLength(1)
    expect(mixed.usedArchivedFallback).toBe(false)

    const archivedOnly = classifyOutlineSources([{ path: "wiki/outlines/backup/old.md" }])
    expect(archivedOnly.usedArchivedFallback).toBe(true)
    expect(archivedOnly.selected).toHaveLength(1)

    expect(classifyOutlineSources([])).toEqual({
      primary: [],
      archived: [],
      selected: [],
      usedArchivedFallback: false,
    })

    expect(groupOutlineSources([])).toEqual([])
    expect(groupOutlineSources([{ path: "wiki/outlines/bak/v1.md" }])).toEqual([
      [{ path: "wiki/outlines/bak/v1.md" }],
    ])
  })

  it("runOutlineRead covers file-missing error, overview fallback truncation/empty/error, chapter_window, volume, and conflicts", async () => {
    const emptyTree: FileNode[] = []
    const baseModel: OutlineModel = {
      schemaVersion: 2,
      updatedAt: "2026-12-01",
      volumes: [
        {
          number: 1,
          title: "第一卷",
          arc: "初入",
          chapters: [
            makeChapter({
              chapter: 1,
              prose: { goal: "", scenes: [], emotion: "" },
              entities: undefined as unknown as string[],
              constraints: undefined as unknown as string[],
              foreshadow: undefined as unknown as { plant: string[]; payoff: string[] },
            }),
            makeChapter({ id: "v1-c2", chapter: 2 }),
          ],
        },
      ],
    }

    // 冲突参数校验
    await expect(
      runOutlineRead("/proj", { filename: "a.md", chapterNumber: 1 }),
    ).rejects.toThrow("参数冲突")
    await expect(
      runOutlineRead("/proj", { window: 1 }),
    ).rejects.toThrow("参数冲突")

    // file 模式目标文件读取失败
    await expect(
      runOutlineRead(
        "/proj",
        { filename: "missing.md" },
        {
          loadOutlineModel: async () => ({ model: null, migratedFrom: null }),
          listDirectory: async () => emptyTree,
          readFileText: async () => {
            throw new Error("ENOENT")
          },
        },
      ),
    ).rejects.toThrow("找不到大纲文件")

    // overview 模式：modelLoaded=false，主大纲超长截断 / 空串 / 抛错降级
    const outlineNodes = [{ name: "story-outline.md", path: "/proj/wiki/outlines/story-outline.md", is_dir: false }]
    const truncated = await runOutlineRead(
      "/proj",
      {},
      {
        loadOutlineModel: async () => ({ model: null, migratedFrom: null }),
        listDirectory: async () => outlineNodes,
        readFileText: async () => "字".repeat(16_500),
      },
    )
    expect(truncated.mode).toBe("overview")
    expect(truncated.primaryMarkdown?.length).toBeLessThan(16_500)

    const emptyMd = await runOutlineRead(
      "/proj",
      {},
      {
        loadOutlineModel: async () => ({ model: null, migratedFrom: null }),
        listDirectory: async () => outlineNodes,
        readFileText: async () => "",
      },
    )
    expect(emptyMd.primaryMarkdown).toBeNull()

    const errMd = await runOutlineRead(
      "/proj",
      {},
      {
        loadOutlineModel: async () => ({ model: null, migratedFrom: null }),
        listDirectory: async () => outlineNodes,
        readFileText: async () => {
          throw new Error("read boom")
        },
      },
    )
    expect(errMd.primaryMarkdown).toBeNull()

    // chapter_window 模式：volume + includeSummaryOnly + 缺字段兜底
    const winSummary = await runOutlineRead(
      "/proj",
      { chapterNumber: 1, window: 1, volume: 1, includeSummaryOnly: true },
      {
        loadOutlineModel: async () => ({ model: baseModel, migratedFrom: null }),
        listDirectory: async () => emptyTree,
      },
    )
    expect(winSummary.mode).toBe("chapter_window")
    expect(winSummary.chapters?.[0]).toMatchObject({
      goal: "",
      entityCount: 0,
      constraintCount: 0,
      foreshadowPlantCount: 0,
      foreshadowPayoffCount: 0,
    })

    // chapter_window 模式：readChapterOutlineDirect 抛错降级 null
    const winDirectErr = await runOutlineRead(
      "/proj",
      { chapterNumber: 1 },
      {
        loadOutlineModel: async () => ({ model: baseModel, migratedFrom: null }),
        listDirectory: async () => emptyTree,
        readChapterOutlineDirect: async () => {
          throw new Error("direct fail")
        },
      },
    )
    expect(winDirectErr.directMarkdown).toBeNull()

    // volume 模式：includeSummaryOnly=true
    const volRes = await runOutlineRead(
      "/proj",
      { volume: 1, includeSummaryOnly: true },
      {
        loadOutlineModel: async () => ({ model: baseModel, migratedFrom: null }),
        listDirectory: async () => emptyTree,
      },
    )
    expect(volRes.mode).toBe("volume")
    expect(volRes.chapters).toHaveLength(2)
  })

  it("upsertTimelineEntry and deleteTimelineEntry cover eventKey dedupe (dupIdx >= 0) and key deletion", async () => {
    const projectPath = "/proj"
    const seeded = await upsertTimelineEntry(projectPath, {
      chapterNumber: 3,
      event: "旧描述",
      eventKey: "duel",
    })
    expect(seeded.entries).toHaveLength(1)

    // originalMatch 未命中，但新 entry 命中既有 (chapterNumber, eventKey)，触发 dupIdx >= 0 覆写去重
    const deduped = await upsertTimelineEntry(
      projectPath,
      { chapterNumber: 3, event: "新描述", eventKey: "duel" },
      { chapterNumber: 99, event: "不存在", eventKey: "missing" },
    )
    expect(deduped.entries).toHaveLength(1)
    expect(deduped.entries[0]?.event).toBe("新描述")

    expect(await deleteTimelineEntry(projectPath, 3, "任意", "not-found")).toBe(false)
    expect(await deleteTimelineEntry(projectPath, 3, "任意", "duel")).toBe(true)
  })
})
