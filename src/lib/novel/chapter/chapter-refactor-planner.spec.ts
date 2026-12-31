// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { FileNode } from "@/types/wiki"
import {
  formatRefactorImpactSummary,
  loadProjectRefactorScanInput,
  planChapterRefactor,
  scanChapterReferenceImpacts,
  type ChapterRefactorScanInput,
} from "./chapter-refactor-planner"

const fsMocks = vi.hoisted(() => ({
  listDirectory: vi.fn<(path: string, opts?: { maxDepth?: number }) => Promise<FileNode[]>>(),
  readFile: vi.fn<(path: string) => Promise<string>>(),
  writeFileAtomic: vi.fn(),
  writeFile: vi.fn(),
  renameFile: vi.fn(),
  deleteFile: vi.fn(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    listDirectory: fsMocks.listDirectory,
    readFile: fsMocks.readFile,
    writeFileAtomic: fsMocks.writeFileAtomic,
    writeFile: fsMocks.writeFile,
    renameFile: fsMocks.renameFile,
    deleteFile: fsMocks.deleteFile,
  }
})

function buildSampleScanInput(): ChapterRefactorScanInput {
  return {
    projectPath: "C:/books/demo",
    existingChapters: [1, 2, 3, 4, 5],
    documents: [
      {
        path: "chapters/ch-001.md",
        kind: "chapter",
        chapterNumber: 1,
        content: "# 第一章\n一切从这里开始，铺垫第三章和第 5 章的伏笔。",
      },
      {
        path: "chapters/ch-003.md",
        kind: "chapter",
        chapterNumber: 3,
        content: "# 第3章\n呼应第一章，同时埋下第四章与第５章的转折。",
      },
      {
        path: "outline/main-outline.md",
        kind: "outline",
        content: "## 总纲\n第十二章尚未写出，但第三章与第四章必须连贯。",
      },
    ],
    snapshots: [
      { path: ".novel/snapshots/001.snapshot.json", chapterNumber: 1 },
      { path: ".novel/snapshots/003.snapshot.json", chapterNumber: 3 },
      { path: ".novel/snapshots/004.snapshot.json", chapterNumber: 4 },
    ],
    domainContainers: {
      characters: {
        version: 1,
        domain: "characters",
        characterStates: {
          characters: [
            {
              characterName: "林烬",
              lastUpdatedChapter: 4,
              lastSeenChapter: 5,
              cultivation: { realm: "筑基", milestones: [{ chapter: 3, realm: "筑基初期" }] },
              chapterSnapshots: { "1": {}, "3": {}, "4": {} },
            },
          ],
        },
        cognitionState: { characters: [], readerKnows: [], lastUpdatedChapter: 4 },
        encounterMatrix: {
          formatVersion: 2,
          chapterScenes: [{ chapter: 3, participants: ["林烬", "苏七"] }],
          customEdges: [{ a: "林烬", b: "沈岚", chapter: 5 }],
        },
      },
      plot: {
        version: 1,
        domain: "plot",
        foreshadowing: {
          items: [
            {
              id: "fs-1",
              name: "青铜古匣",
              plantedChapter: 1,
              advancedChapters: [3, 4],
              nextTouchChapter: 5,
              targetPayoffRange: [4, 10],
            },
          ],
        },
        subplotBoard: {
          subplots: [{ id: "sp-1", title: "北境失踪案", startChapter: 3, lastSeenChapter: 4 }],
        },
      },
      ledgers: {
        version: 1,
        domain: "ledgers",
        emotionalArcs: {
          beats: [{ character: "林烬", chapterNumber: 3, emotion: "决意" }],
          debtLedger: [{ characterName: "林烬", lastUpdatedChapter: 4, history: [{ chapter: 3, delta: -1 }] }],
        },
        resourceLedger: {
          entries: [
            {
              item: "玄铁令",
              acquiredChapter: 2,
              lastAuditedChapter: 4,
              transferHistory: [{ fromChapter: 3, fromHolder: "苏七", toHolder: "林烬" }],
              chapterBalances: { "3": { chapterNumber: 3, balance: 1 } },
            },
          ],
        },
        particleLedger: {
          entries: [{ kind: "money", character: "林烬", name: "灵石", chapter: 4, delta: -20 }],
        },
      },
      summaries: {
        version: 1,
        domain: "summaries",
        chapterSummaries: {
          entries: [
            { chapter: 1, happened: "开篇" },
            { chapter: 3, happened: "初遇" },
            { chapter: 4, happened: "伏击" },
          ],
        },
      },
    },
    timeline: {
      version: 1,
      entries: [
        { chapterNumber: 1, event: "离山" },
        { chapterNumber: 3, event: "入城" },
      ],
      calendar: {
        calendarName: "天元历",
        epochLabel: "天元",
        chapterUnitLabel: "章",
        anchors: [{ chapterNumber: 4, calendarDate: "天元三年秋" }],
      },
    },
    outlineModel: {
      schemaVersion: 2,
      volumes: [
        {
          number: 1,
          title: "第一卷",
          chapters: [
            { id: "v01c001", volume: 1, chapter: 1, title: "起程" },
            { id: "v01c003", volume: 1, chapter: 3, title: "夜袭" },
            { id: "v01c005", volume: 1, chapter: 5, title: "破局" },
          ],
        },
      ],
    },
    status: {
      schema_version: "1",
      current_task: { chapter_number: 4 },
    },
  }
}

describe("chapter-refactor-planner (#142.1 只读规划器)", () => {
  afterEach(() => {
    vi.clearAllMocks()
  })

  it("insert: 在第 3 章前插入 2 章时生成确定性顺延映射与 4 域容器全量影响矩阵", () => {
    const plan = planChapterRefactor(
      buildSampleScanInput(),
      { kind: "insert", atChapter: 3, count: 2 },
      { generatedAt: "2026-12-30T00:00:00.000Z" },
    )

    expect(plan.readonlyPreviewOnly).toBe(true)
    expect(plan.remapTable.oldToNew).toEqual({ 3: 5, 4: 6, 5: 7 })
    expect(plan.remapTable.addedChapters).toEqual([3, 4])
    expect(plan.remapTable.warnings).toEqual([])
    expect(plan.summary.affectedChapterFiles).toBe(1)
    expect(plan.summary.affectedSnapshots).toBe(2)
    expect(plan.summary.affectedForeshadowing).toBe(2)
    expect(plan.summary.affectedCharacterSlices).toBe(4)
    expect(plan.summary.affectedLedgerRecords).toBe(4)
    expect(plan.summary.affectedSummaryRecords).toBe(2)
    expect(plan.summary.affectedTimelineEntries).toBe(2)
    expect(plan.summary.affectedOutlineChapters).toBe(2)
    expect(plan.summary.affectedStatusRefs).toBe(1)
    expect(plan.summary.affectedCrossReferences).toBe(7)
    expect(plan.crossReferences.map((r) => r.rawText)).toEqual([
      "第三章",
      "第 5 章",
      "第3章",
      "第四章",
      "第５章",
      "第三章",
      "第四章",
    ])
    expect(plan.summary.riskLevel).toBe("medium")

    const summaryText = formatRefactorImpactSummary(plan)
    expect(summaryText).toContain("操作类型：insert")
    expect(summaryText).toContain("第3章 -> 第5章")
    expect(summaryText).toContain("plot-store.json#foreshadowing (container)")
  })

  it("split: 将第 3 章拆分为 3 章时保留第 3 章首段并顺延第 4/5 章 +2", () => {
    const plan = planChapterRefactor(buildSampleScanInput(), {
      kind: "split",
      targetChapter: 3,
      parts: 3,
    })

    expect(plan.remapTable.oldToNew).toEqual({ 4: 6, 5: 7 })
    expect(plan.remapTable.addedChapters).toEqual([4, 5])
    expect(plan.remapTable.entries.filter((e) => e.action === "split_primary")).toHaveLength(1)
    expect(plan.remapTable.entries.filter((e) => e.action === "split_extra")).toHaveLength(2)
    // 第 3 章本身作为拆分主体也在受影响集合内
    const snapImpact = plan.storeImpacts.find((s) => s.sourceId === "snapshots/*.snapshot.json")
    expect(snapImpact?.affectedChapters).toEqual([3, 4])
  })

  it("merge: 合并第 2/3 章到第 2 章时生成紧凑前移映射，并能告警非连续并章", () => {
    const contiguous = planChapterRefactor(buildSampleScanInput(), {
      kind: "merge",
      sourceChapters: [3, 2],
    })
    expect(contiguous.remapTable.oldToNew).toEqual({ 3: 2, 4: 3, 5: 4 })
    expect(contiguous.remapTable.mergedAwayChapters).toEqual([3])
    expect(contiguous.remapTable.warnings).toEqual([])

    const nonContiguous = planChapterRefactor(buildSampleScanInput(), {
      kind: "merge",
      sourceChapters: [2, 4],
      targetChapter: 4,
    })
    expect(nonContiguous.remapTable.oldToNew).toEqual({ 2: 3, 3: 2, 4: 3, 5: 4 })
    expect(nonContiguous.remapTable.warnings.some((w) => w.includes("非连续"))).toBe(true)
    expect(nonContiguous.summary.riskLevel).toBe("high")
  })

  it("renumber: 支持跳号连续重编号与显式映射碰撞告警", () => {
    const gapPlan = planChapterRefactor(
      { existingChapters: [1, 3, 7] },
      { kind: "renumber", startChapter: 1 },
    )
    expect(gapPlan.remapTable.oldToNew).toEqual({ 3: 2, 7: 3 })
    expect(gapPlan.remapTable.warnings).toEqual([])

    const conflictPlan = planChapterRefactor(
      { existingChapters: [1, 2, 3] },
      { kind: "renumber", explicitMapping: { 2: 1, 3: 2 } },
    )
    expect(conflictPlan.remapTable.warnings.some((w) => w.includes("映射冲突"))).toBe(true)
  })

  it("scanChapterReferenceImpacts: 精准识别中文复合数字、全角与阿拉伯数字「第N章」引用", () => {
    const plan = planChapterRefactor(
      { existingChapters: [1, 12, 105] },
      { kind: "insert", atChapter: 10, count: 1 },
    )
    const refs = scanChapterReferenceImpacts(
      [
        {
          path: "chapters/ch-001.md",
          kind: "chapter",
          chapterNumber: 1,
          content: "参考第一章（不受影响）、第十二章、第 12 章、第１２章，以及第一百零五章和第105章。",
        },
      ],
      plan.remapTable,
    )

    expect(refs.map((r) => [r.rawText, r.referencedChapter, r.remappedChapter])).toEqual([
      ["第十二章", 12, 13],
      ["第 12 章", 12, 13],
      ["第１２章", 12, 13],
      ["第一百零五章", 105, 106],
      ["第105章", 105, 106],
    ])
  })

  it("兼容旧分散真源回退（domainContainers 缺失时读取 legacyStores 并标记 storageMode=legacy）", () => {
    const legacyPlan = planChapterRefactor(
      {
        existingChapters: [1, 2, 3],
        legacyStores: {
          "character-states.json": {
            characters: [{ characterName: "苏七", lastUpdatedChapter: 3, chapterSnapshots: { "3": {} } }],
          },
          "foreshadowing-tracker.json": {
            items: [{ id: "f1", name: "旧伏笔", plantedChapter: 2, advancedChapters: [3] }],
          },
          "chapter-summaries.json": {
            entries: [{ chapter: 3, happened: "旧摘要" }],
          },
        },
      },
      { kind: "insert", atChapter: 2, count: 1 },
    )

    const charImpact = legacyPlan.storeImpacts.find((s) => s.sourceId === "characters-store.json#characterStates")
    const fsImpact = legacyPlan.storeImpacts.find((s) => s.sourceId === "plot-store.json#foreshadowing")
    const sumImpact = legacyPlan.storeImpacts.find((s) => s.sourceId === "summaries-store.json#chapterSummaries")
    expect(charImpact?.storageMode).toBe("legacy")
    expect(charImpact?.affectedRecordCount).toBe(1)
    expect(fsImpact?.storageMode).toBe("legacy")
    expect(fsImpact?.affectedRecordCount).toBe(1)
    expect(sumImpact?.storageMode).toBe("legacy")
    expect(sumImpact?.affectedRecordCount).toBe(1)
  })

  it("loadProjectRefactorScanInput: 严格只读采集项目文件并自动回退缺失分片的旧真源", async () => {
    const root = "C:/books/readonly-test"
    fsMocks.listDirectory.mockResolvedValue([
      {
        name: "chapters",
        path: `${root}/chapters`,
        is_dir: true,
        children: [
          { name: "ch-001.md", path: `${root}/chapters/ch-001.md`, is_dir: false },
          { name: "ch-002.md", path: `${root}/chapters/ch-002.md`, is_dir: false },
        ],
      },
      {
        name: ".novel",
        path: `${root}/.novel`,
        is_dir: true,
        children: [
          {
            name: "snapshots",
            path: `${root}/.novel/snapshots`,
            is_dir: true,
            children: [
              { name: "002.snapshot.json", path: `${root}/.novel/snapshots/002.snapshot.json`, is_dir: false },
            ],
          },
        ],
      },
    ])

    const files: Record<string, string> = {
      [`${root}/chapters/ch-001.md`]: "---\nchapter_number: 1\n---\n呼应第二章。",
      [`${root}/chapters/ch-002.md`]: "# 第二章\n正文内容。",
      [`${root}/.novel/plot-store.json`]: JSON.stringify({
        version: 1,
        domain: "plot",
        foreshadowing: { items: [{ id: "f1", name: "玉佩", plantedChapter: 2 }] },
      }),
      [`${root}/.novel/character-states.json`]: JSON.stringify({
        characters: [{ characterName: "林烬", lastUpdatedChapter: 2 }],
      }),
      [`${root}/.novel/timeline.json`]: JSON.stringify({
        version: 1,
        entries: [{ chapterNumber: 2, event: "启程" }],
      }),
    }
    fsMocks.readFile.mockImplementation(async (p) => {
      const hit = files[p]
      if (hit === undefined) throw new Error(`ENOENT: ${p}`)
      return hit
    })

    const loaded = await loadProjectRefactorScanInput(root)
    expect(loaded.input.existingChapters).toEqual([1, 2])
    expect(loaded.input.snapshots).toHaveLength(1)
    expect(loaded.input.domainContainers?.plot).toBeTruthy()
    expect(loaded.input.legacyStores?.["character-states.json"]).toBeTruthy()

    const plan = planChapterRefactor(loaded.input, { kind: "insert", atChapter: 2, count: 1 })
    expect(plan.summary.affectedForeshadowing).toBe(1)
    expect(plan.summary.affectedCharacterSlices).toBe(1)
    expect(plan.summary.affectedTimelineEntries).toBe(1)
    expect(plan.summary.affectedCrossReferences).toBe(2)

    // 严格零写盘不变量断言
    expect(fsMocks.writeFileAtomic).not.toHaveBeenCalled()
    expect(fsMocks.writeFile).not.toHaveBeenCalled()
    expect(fsMocks.renameFile).not.toHaveBeenCalled()
    expect(fsMocks.deleteFile).not.toHaveBeenCalled()
  })

  it("静态源码不变量：规划器与预览弹窗零写盘调用且零导入 src/lib/novel/canon/**", () => {
    const plannerSource = readFileSync(
      resolve(process.cwd(), "src/lib/novel/chapter/chapter-refactor-planner.ts"),
      "utf8",
    )
    const dialogSource = readFileSync(
      resolve(process.cwd(), "src/components/novel/chapter-refactor-preview-dialog.tsx"),
      "utf8",
    )
    const forbiddenWriteRe = /\b(writeFileAtomic|writeFilesAtomic|writeFile|renameFile|deleteFile|removeFile|createDirectory)\b/
    const forbiddenCanonRe = /from\s+["'][^"']*(?:\/canon(?:\/|["'])|character-state|resource-ledger-slice|outline-model)/

    expect(plannerSource).not.toMatch(forbiddenWriteRe)
    expect(dialogSource).not.toMatch(forbiddenWriteRe)
    expect(plannerSource).not.toMatch(forbiddenCanonRe)
    expect(dialogSource).not.toMatch(forbiddenCanonRe)
  })

  it("#208-5: merge 过滤非现有章号避免映射分裂、修正「十万/十亿」解析、Frontmatter 剥 BOM 且不穿透正文", async () => {
    // 1. 现有章 [1, 3, 4, 5] 合并 [2, 3, 4] -> target 4（第 2 章不存在）：源章 3 与目标章 4 必须一致映射到 3
    const mergeWithMissing = planChapterRefactor(
      { existingChapters: [1, 3, 4, 5] },
      { kind: "merge", sourceChapters: [2, 3, 4], targetChapter: 4 },
    )
    expect(mergeWithMissing.remapTable.mergedAwayChapters).toEqual([3])
    expect(mergeWithMissing.remapTable.oldToNew).toEqual({ 3: 3, 4: 3, 5: 4 })
    const entry3 = mergeWithMissing.remapTable.entries.find((e) => e.oldChapter === 3)
    const entry4 = mergeWithMissing.remapTable.entries.find((e) => e.oldChapter === 4)
    expect(entry3?.newChapter).toBe(3)
    expect(entry4?.newChapter).toBe(3)

    // 2. 「十万」= 100000、「十亿」= 1000000000，不再错算 110000
    const bigPlan = planChapterRefactor(
      { existingChapters: [100000, 200000, 1000000000] },
      { kind: "insert", atChapter: 100000, count: 1 },
    )
    const bigRefs = scanChapterReferenceImpacts(
      [
        {
          path: "chapters/ch-001.md",
          kind: "chapter",
          chapterNumber: 1,
          content: "伏笔将在第十万章、第二十万章与第十亿章回收。",
        },
      ],
      bigPlan.remapTable,
    )
    expect(bigRefs.map((r) => [r.rawText, r.referencedChapter, r.remappedChapter])).toEqual([
      ["第十万章", 100000, 100001],
      ["第二十万章", 200000, 200001],
      ["第十亿章", 1000000000, 1000000001],
    ])

    // 3. loadProjectRefactorScanInput 正确剥离 UTF-8 BOM 并在闭合 --- 内提取 chapter_number（不被正文穿透）
    const root = "C:/books/bom-fm-test"
    fsMocks.listDirectory.mockResolvedValue([
      {
        name: "chapters",
        path: `${root}/chapters`,
        is_dir: true,
        children: [
          { name: "intro.md", path: `${root}/chapters/intro.md`, is_dir: false },
          { name: "ch-008.md", path: `${root}/chapters/ch-008.md`, is_dir: false },
        ],
      },
    ])
    const files: Record<string, string> = {
      [`${root}/chapters/intro.md`]: "\uFEFF---\ntitle: 带BOM的第七章\nchapter_number: 7\n---\n正文内容。",
      [`${root}/chapters/ch-008.md`]: "---\ntitle: 无章号头\n---\n正文分割线：\n---\nchapter_number: 99\n正文结束。",
    }
    fsMocks.readFile.mockImplementation(async (p) => {
      const hit = files[p]
      if (hit === undefined) throw new Error(`ENOENT: ${p}`)
      return hit
    })
    const loaded = await loadProjectRefactorScanInput(root)
    expect(loaded.input.existingChapters).toEqual([7, 8])
  })
})
