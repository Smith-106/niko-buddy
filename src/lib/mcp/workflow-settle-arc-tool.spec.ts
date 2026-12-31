// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * workflow-settle-arc-tool.spec.ts — `workflow.settle_arc` `GAP-06` 完本门控单元测试。
 *
 * 覆盖：
 *  1. `compass.openThreads` 非空 / `finalVolumeDeclared=true` 时拒绝 `bookCompleted=true`，零状态/摘要落盘；
 *  2. `evaluateCompletionChecklist` 任一阻塞项未过（活跃伏笔、未收束支线、endingAnswered=false、characterFatesClear=false）
 *     返回结构化拒绝与失败项诊断；
 *  3. 指南针与完结清单全部满足时放行 `bookCompleted=true`，写入 `status.json` 并返回 `completionGate.allowed=true`；
 *  4. 常规弧/卷末结算（非 `bookCompleted=true`）不受完本清单阻断。
 */

import { describe, expect, it, vi } from "vitest"
import type { NovelSessionStatus } from "@/lib/novel/control-plane"
import { createEmptyStoryCompass, type CompletionChecklistInput, type StoryCompass } from "@/lib/novel/director"
import { runWorkflowSettleArc, type WorkflowSettleArcDeps } from "./workflow-settle-arc-tool"

function makeStatus(overrides: Partial<NovelSessionStatus> = {}): NovelSessionStatus {
  return {
    schema_version: 1,
    project_path: "/proj",
    updated_at: "2026-12-04T00:00:00.000Z",
    arc_settlement_completed: {},
    book_completed: false,
    ...overrides,
  } as NovelSessionStatus
}

function createDeps(overrides: {
  compass?: Partial<StoryCompass>
  checklistInput?: Partial<CompletionChecklistInput>
  recordArcSettlement?: WorkflowSettleArcDeps["recordArcSettlement"]
  saveSegmentSummaries?: WorkflowSettleArcDeps["saveSegmentSummaries"]
} = {}): Partial<WorkflowSettleArcDeps> {
  return {
    listChapters: async () => [{ name: "chapter-010.md", path: "/proj/wiki/chapters/chapter-010.md" }],
    loadOutlineModel: async () => ({ model: null, migratedFrom: null }),
    getChapterVolumes: async () => [],
    loadSegmentSummaries: async () => ({}),
    saveSegmentSummaries: overrides.saveSegmentSummaries ?? vi.fn(async () => true),
    recordArcSettlement:
      overrides.recordArcSettlement
      ?? vi.fn(async (input) =>
        makeStatus({
          book_completed: input.bookCompleted === true,
        }),
      ),
    loadStoryCompass: async () => ({
      ...createEmptyStoryCompass("2026-12-04T00:00:00.000Z"),
      ...overrides.compass,
    }),
    collectCompletionChecklistInput: async (_pp, _ch, opts) => ({
      completedChapters: 10,
      scaleRange: opts?.scaleRange ?? null,
      endingAnswered: opts?.endingAnswered ?? false,
      openThreads: opts?.openThreads ?? [],
      activeForeshadowCount: 0,
      characterFatesClear: opts?.characterFatesClear ?? false,
      userExpectationMet: opts?.userExpectationMet ?? null,
      ...overrides.checklistInput,
    }),
    now: () => "2026-12-04T12:00:00.000Z",
  }
}

describe("workflow.settle_arc — GAP-06 bookCompleted 指南针与完结清单门控", () => {
  it("openThreads 非空时硬拒绝 bookCompleted=true，不落盘 status.json 或 segment-summaries", async () => {
    const recordSpy = vi.fn(async () => makeStatus({ book_completed: true }))
    const summarySpy = vi.fn(async () => true)
    const result = await runWorkflowSettleArc(
      "/proj",
      {
        chapterNumber: 10,
        volumeNumber: 1,
        arcSummary: "第10章摘要",
        bookCompleted: true,
      },
      createDeps({
        compass: { openThreads: ["[主线] 古钟幕后主使身份未明"] },
        recordArcSettlement: recordSpy,
        saveSegmentSummaries: summarySpy,
      }),
    )

    expect(result.refused).toBe(true)
    expect(result.statusJsonUpdated).toBe(false)
    expect(result.segmentSummariesUpdated).toBe(false)
    expect(result.bookCompletedState).toBe(false)
    expect(result.updatedFields).toEqual({})
    expect(result.completionGate?.checked).toBe(true)
    expect(result.completionGate?.allowed).toBe(false)
    expect(result.completionGate?.compassVerdict.allowed).toBe(false)
    expect(result.completionGate?.refusalReasons.join("\n")).toContain("open_threads 非空")
    expect(result.workflowHint).toContain("门控拒绝")
    expect(recordSpy).not.toHaveBeenCalled()
    expect(summarySpy).not.toHaveBeenCalled()
  })

  it("finalVolumeDeclared=true 时拒绝重复宣告完本", async () => {
    const recordSpy = vi.fn(async () => makeStatus({ book_completed: true }))
    const result = await runWorkflowSettleArc(
      "/proj",
      { bookCompleted: true },
      createDeps({
        compass: { finalVolumeDeclared: true, finalVolumeNumber: 3 },
        recordArcSettlement: recordSpy,
      }),
    )

    expect(result.refused).toBe(true)
    expect(result.completionGate?.allowed).toBe(false)
    expect(result.completionGate?.compassVerdict.reason).toContain("收官卷已宣告")
    expect(recordSpy).not.toHaveBeenCalled()
  })

  it("活跃伏笔未归零或支线未收束时由 evaluateCompletionChecklist 阻断完本并列出 failedItems", async () => {
    const recordSpy = vi.fn(async () => makeStatus({ book_completed: true }))
    const result = await runWorkflowSettleArc(
      "/proj",
      { bookCompleted: true },
      createDeps({
        checklistInput: {
          activeForeshadowCount: 2,
          openThreads: ["暗渠盐帮余党去向"],
        },
        recordArcSettlement: recordSpy,
      }),
    )

    expect(result.refused).toBe(true)
    expect(result.completionGate?.allowed).toBe(false)
    expect(result.completionGate?.checklist.allPassed).toBe(false)
    const failedIds = result.completionGate?.failedItems.map((i) => i.id)
    expect(failedIds).toContain("foreshadowing_zero")
    expect(failedIds).toContain("threads_closed")
    expect(result.completionGate?.refusalReasons.join(" ")).toContain("活跃伏笔 2 条未归零")
    expect(recordSpy).not.toHaveBeenCalled()
  })

  it("显式传入 endingAnswered=false 或 characterFatesClear=false 时拒绝完本", async () => {
    const recordSpy = vi.fn(async () => makeStatus({ book_completed: true }))
    const result = await runWorkflowSettleArc(
      "/proj",
      {
        bookCompleted: true,
        endingAnswered: false,
        characterFatesClear: false,
      },
      createDeps({ recordArcSettlement: recordSpy }),
    )

    expect(result.refused).toBe(true)
    const failedIds = result.completionGate?.failedItems.map((i) => i.id)
    expect(failedIds).toEqual(["ending_achieved", "character_fates"])
    expect(recordSpy).not.toHaveBeenCalled()
  })

  it("指南针与完结六项清单全部通过时放行 bookCompleted=true 并落盘 status.json", async () => {
    const recordSpy = vi.fn(async (input) =>
      makeStatus({ book_completed: input.bookCompleted === true }),
    )
    const result = await runWorkflowSettleArc(
      "/proj",
      {
        chapterNumber: 40,
        volumeNumber: 4,
        volumeSummary: "全书终卷收束",
        bookCompleted: true,
        endingAnswered: true,
        characterFatesClear: true,
        userExpectationMet: true,
      },
      createDeps({
        compass: {
          endingDirection: "林澈揭开古钟真相后退出江湖",
          estimatedScale: "约 35-45 章",
          openThreads: [],
          finalVolumeDeclared: false,
        },
        checklistInput: {
          completedChapters: 40,
          activeForeshadowCount: 0,
          openThreads: [],
        },
        recordArcSettlement: recordSpy,
      }),
    )

    expect(result.refused).toBe(false)
    expect(result.statusJsonUpdated).toBe(true)
    expect(result.segmentSummariesUpdated).toBe(true)
    expect(result.bookCompletedState).toBe(true)
    expect(result.completionGate?.allowed).toBe(true)
    expect(result.completionGate?.checklist.recommendation).toBe("complete_book")
    expect(recordSpy).toHaveBeenCalledTimes(1)
  })

  it("非 bookCompleted=true 的常规弧末结算不受完本门控阻断", async () => {
    const result = await runWorkflowSettleArc(
      "/proj",
      {
        chapterNumber: 10,
        volumeNumber: 1,
        arcReview: true,
      },
      createDeps({
        compass: { openThreads: ["长线仍在推进"] },
        checklistInput: { activeForeshadowCount: 5 },
      }),
    )

    expect(result.refused).toBeUndefined()
    expect(result.completionGate).toBeUndefined()
    expect(result.statusJsonUpdated).toBe(true)
    expect(result.updatedFields.arcReview).toBe(true)
  })

  it("bookCompleted=true 且未显式传入完本检查布尔值时 fail-closed 拒绝结算", async () => {
    const recordSpy = vi.fn(async () => makeStatus({ book_completed: true }))
    const result = await runWorkflowSettleArc(
      "/proj",
      {
        chapterNumber: 10,
        volumeNumber: 1,
        bookCompleted: true,
      },
      createDeps({ recordArcSettlement: recordSpy }),
    )

    expect(result.refused).toBe(true)
    expect(result.completionGate?.allowed).toBe(false)
    const failedIds = result.completionGate?.failedItems.map((i) => i.id)
    expect(failedIds).toContain("ending_achieved")
    expect(failedIds).toContain("character_fates")
    expect(result.statusJsonUpdated).toBe(false)
    expect(recordSpy).not.toHaveBeenCalled()
  })

  it("bookCompleted=true 时 loadStoryCompass 抛错必须 fail-closed 拒绝且不写入状态", async () => {
    const recordSpy = vi.fn(async () => makeStatus({ book_completed: true }))
    const result = await runWorkflowSettleArc(
      "/proj",
      {
        chapterNumber: 10,
        volumeNumber: 1,
        bookCompleted: true,
        endingAnswered: true,
        characterFatesClear: true,
      },
      {
        ...createDeps({ recordArcSettlement: recordSpy }),
        loadStoryCompass: async () => {
          throw new Error("corrupt story-compass.json")
        },
      },
    )

    expect(result.refused).toBe(true)
    expect(result.completionGate?.allowed).toBe(false)
    expect(result.statusJsonUpdated).toBe(false)
    expect(recordSpy).not.toHaveBeenCalled()
  })

  it("自动解析章号/卷号/弧标并覆盖 segmentSummaries 多键回写与失败守卫", async () => {
    let savedSummaries: Record<string, string> = {}
    const r1 = await runWorkflowSettleArc(
      "/proj",
      { arcSummary: "第一卷大结局前", arcReviewNotes: "节奏稳" },
      {
        ...createDeps({
          saveSegmentSummaries: async (_pp, next) => {
            savedSummaries = next
            return true
          },
        }),
        listChapters: async () => [
          { name: "chapter_003.md", path: "/proj/3.md" },
          { name: "chapter_005.md", path: "/proj/5.md" },
        ],
        loadOutlineModel: async () => ({
          model: {
            schemaVersion: 2,
            updatedAt: "2026-12-06T00:00:00Z",
            volumes: [{
              number: 2,
              title: "第二卷",
              arc: "北境暗涌",
              chapters: [{
                id: "v02c005",
                volume: 2,
                chapter: 5,
                title: "第5章",
                pov: "主角",
                arc: "",
                entities: [],
                foreshadow: { plant: [], payoff: [] },
                constraints: [],
                prose: { goal: "收尾", scenes: ["场1"], emotion: "紧" },
                updatedAt: "2026-12-06T00:00:00Z",
              }],
            }],
          },
          migratedFrom: null,
        }),
      },
    )
    expect(r1.chapterNumber).toBe(5)
    expect(r1.volumeNumber).toBe(2)
    expect(savedSummaries["v2:北境暗涌"]).toBe("第一卷大结局前")
    expect(savedSummaries["arc_review:5"]).toBe("节奏稳")

    const r2 = await runWorkflowSettleArc(
      "/proj",
      { arcSummary: "无编号章节回退卷Meta" },
      {
        ...createDeps({ saveSegmentSummaries: async () => false }),
        listChapters: async () => [{ name: "intro.md", path: "/p/i.md" }, { name: "epilogue.md", path: "/p/e.md" }],
        loadOutlineModel: async () => ({ model: null, migratedFrom: null }),
        getChapterVolumes: async () => [{ volumeNumber: 3, title: "沧溟篇", summary: "", chapterRangeStart: 1, chapterRangeEnd: 5 }],
      },
    )
    expect(r2.chapterNumber).toBe(2)
    expect(r2.volumeNumber).toBe(3)
    expect(r2.segmentSummariesUpdated).toBe(false)

    const r3 = await runWorkflowSettleArc(
      "/proj",
      { volumeNumber: 4, arcSummary: "仅卷号弧摘要", arcReviewNotes: "仅卷复盘" },
      {
        recordArcSettlement: vi.fn(async () => makeStatus()),
        saveSegmentSummaries: async (_pp, next) => {
          savedSummaries = next
          return true
        },
        loadSegmentSummaries: async () => ({}),
        listChapters: async () => [],
      },
    )
    expect(r3.settlementKey).toBe("v4")
    expect(savedSummaries["arc:v4"]).toBe("仅卷号弧摘要")
    expect(savedSummaries["arc_review:v4"]).toBe("仅卷复盘")

    await expect(
      runWorkflowSettleArc("/proj", { volumeSummary: "缺卷" }, {
        ...createDeps(),
        listChapters: async () => [],
      }),
    ).rejects.toThrow("volumeNumber")
    await expect(
      runWorkflowSettleArc("/proj", { arcReview: true }, {
        ...createDeps(),
        listChapters: async () => [],
      }),
    ).rejects.toThrow("chapterNumber 或 volumeNumber")
  })

  it("DEF-W2-015: collectCompletionChecklistInput 返回 loadErrors 或抛错时拒绝 bookCompleted=true", async () => {
    const recordSpy = vi.fn(async () => makeStatus({ book_completed: true }))
    const resLoadErrors = await runWorkflowSettleArc(
      "/proj",
      {
        chapterNumber: 10,
        volumeNumber: 1,
        bookCompleted: true,
        endingAnswered: true,
        characterFatesClear: true,
      },
      {
        ...createDeps({ recordArcSettlement: recordSpy }),
        collectCompletionChecklistInput: async () => ({
          completedChapters: 10,
          scaleRange: null,
          endingAnswered: true,
          openThreads: [],
          activeForeshadowCount: 0,
          characterFatesClear: true,
          userExpectationMet: null,
          loadErrors: ["foreshadowing-tracker 读取失败：corrupt"],
        }),
      },
    )
    expect(resLoadErrors.refused).toBe(true)
    expect(resLoadErrors.completionGate?.allowed).toBe(false)
    expect(recordSpy).not.toHaveBeenCalled()

    const resThrown = await runWorkflowSettleArc(
      "/proj",
      {
        chapterNumber: 10,
        volumeNumber: 1,
        bookCompleted: true,
        endingAnswered: true,
        characterFatesClear: true,
      },
      {
        ...createDeps({ recordArcSettlement: recordSpy }),
        collectCompletionChecklistInput: async () => {
          throw new Error("EIO: disk failure")
        },
      },
    )
    expect(resThrown.refused).toBe(true)
    expect(resThrown.completionGate?.allowed).toBe(false)
    expect(recordSpy).not.toHaveBeenCalled()
  })

  it("DEF-W2-071: persistSettlementSummaries 在 loadSegmentSummaries 失败时 fail-closed，绝不以空表覆写", async () => {
    const saveSpy = vi.fn(async () => true)
    const recordSpy = vi.fn(async () => makeStatus())
    await expect(
      runWorkflowSettleArc(
        "/proj",
        { chapterNumber: 5, volumeNumber: 1, arcSummary: "新弧摘要" },
        {
          ...createDeps({ saveSegmentSummaries: saveSpy, recordArcSettlement: recordSpy }),
          loadSegmentSummaries: async () => {
            throw new Error("段摘要文件损坏")
          },
        },
      ),
    ).rejects.toThrow(/段摘要文件损坏/)
    expect(saveSpy).not.toHaveBeenCalled()
    expect(recordSpy).not.toHaveBeenCalled()
  })

  it("#216-3: settle_arc 输出只读 secrecyUnlockHints（联动 unlockCondition 与已回收伏笔），绝不自动改锁", async () => {
    const res = await runWorkflowSettleArc(
      "/proj",
      {
        chapterNumber: 66,
        volumeNumber: 3,
        arcSummary: "第66章在议事堂公开锈疫源头真相",
        arcReview: true,
      },
      {
        ...createDeps(),
        loadSecrecyLocks: async () => ({
          schemaVersion: 1,
          updatedAt: "2026-12-30T00:00:00.000Z",
          locks: [
            {
              secretId: "lock-rust-plague-source",
              title: "锈疫源头",
              holders: ["林渊"],
              forbiddenWitnesses: ["苏清璃"],
              triggerLexemes: ["锈疫母株"],
              unlockCondition: "第66章公开",
              plantedChapter: 3,
              status: "active",
            },
          ],
        }),
        loadForeshadowingTracker: async () => ({
          lastUpdated: "2026-12-30T00:00:00.000Z",
          items: [
            {
              id: "fs-rust",
              name: "锈疫源头",
              description: "源头真相",
              status: "resolved",
              plantedChapter: 3,
              advancedChapters: [],
              resolvedChapter: 66,
              relatedCharacters: ["林渊"],
              relatedEvents: [],
              notes: "",
            },
          ],
        }),
      },
    )

    expect(res.statusJsonUpdated).toBe(true)
    expect(res.secrecyUnlockHints).toHaveLength(1)
    expect(res.secrecyUnlockHints?.[0]).toMatchObject({
      secretId: "lock-rust-plague-source",
      matchedForeshadowingIds: ["fs-rust"],
      suggestedUnlockedAtChapter: 66,
    })
    expect(res.secrecyUnlockHints?.[0]?.suggestion).toContain("只读核验提示")
    expect(res.workflowHint).toContain("1 条保密锁疑似已满足解锁条件或超期未解")
    expect(res.workflowHint).toContain("rules.upsert_invariants")
  })

  it("Issue #219-2: 卷末结算自动生成跨卷交接包并在结果中附带 handoffPack 摘要", async () => {
    const genSpy = vi.fn(async () => ({
      volume: 1,
      jsonPath: "/proj/.novel/handoffs/vol-01-handoff.json",
      markdownPath: "/proj/.novel/handoffs/vol-01-handoff.md",
      sha256: "b".repeat(64),
      ledgerReconciliation: {
        ok: true,
        errorCount: 0,
        warningCount: 0,
        checkedChapters: 10,
        discrepancies: [],
        characterAppearances: { 林渊: 10 },
      },
      openForeshadowingCount: 4,
      activeSecrecyLockCount: 2,
      pack: {} as never,
    }))

    const res = await runWorkflowSettleArc(
      "/proj",
      {
        chapterNumber: 10,
        volumeNumber: 1,
        arcLabel: "第一卷 潜龙出渊",
        volumeSummary: "第一卷完结总结。",
        createBackup: false,
      },
      {
        ...createDeps(),
        generateVolumeHandoffPack: genSpy,
      },
    )

    expect(genSpy).toHaveBeenCalledTimes(1)
    expect(res.handoffPack).toEqual({
      volume: 1,
      jsonPath: "/proj/.novel/handoffs/vol-01-handoff.json",
      markdownPath: "/proj/.novel/handoffs/vol-01-handoff.md",
      sha256: "b".repeat(64),
      ledgerReconciliation: {
        ok: true,
        errorCount: 0,
        warningCount: 0,
        checkedChapters: 10,
        discrepancies: [],
        characterAppearances: { 林渊: 10 },
      },
      openForeshadowingCount: 4,
      activeSecrecyLockCount: 2,
    })
  })
})
