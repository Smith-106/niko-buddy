// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import type { SubplotBoardStore } from "@/lib/novel/canon"
import type { EmotionLedgerStore, EmotionalArcStore } from "@/lib/novel/character"
import type { ChapterDraft, NovelSessionStatus } from "@/lib/novel/control-plane"
import type { OutlineModel } from "@/lib/novel/director"
import type { ForeshadowingStore } from "@/lib/novel/memory"
import type { NovelReviewResult } from "@/lib/novel/review"
import { runAuditLongformHealth } from "./phase3-read-tools"
import {
  collectCanonRiskHealth,
  collectChaseDebtHealth,
  collectDraftsHealth,
  collectEmotionHealth,
  collectForeshadowingHealth,
  loadHealthSources,
  parseAuditHealthParams,
  parseHealthSections,
  resolveHealthChapterWindow,
  type AuditLongformHealthDeps,
  type HealthTriggerBuckets,
} from "./phase3-read-tools-health"

function emptyBuckets(): HealthTriggerBuckets {
  return { p0Triggers: [], p1Triggers: [], p2Triggers: [], degradedSignals: [] }
}

function makeDeps(overrides: Partial<AuditLongformHealthDeps> = {}): AuditLongformHealthDeps {
  return {
    loadForeshadowing: async () => ({ items: [], lastUpdated: "" }),
    loadStatus: async () => null,
    loadSubplotBoard: async () => ({ items: [], lastUpdated: "" }),
    loadEmotionLedger: async () => ({ entries: [], lastUpdated: "" }),
    loadEmotionalArcs: async () => ({ beats: [], lastUpdated: "" }),
    listDrafts: async () => [],
    listChapters: async () => [],
    loadOutlineModel: async () => ({ model: null }),
    runContinuityPreflight: async () => [],
    ...overrides,
  }
}

describe("phase3-read-tools-health — param parsers & source loader error handling", () => {
  it("parseHealthSections validates types, emptiness, length cap, invalid values, and deduplication", () => {
    expect(parseHealthSections(undefined, "audit")).toHaveLength(5)
    expect(parseHealthSections(null, "audit")).toHaveLength(5)
    expect(() => parseHealthSections("drafts", "audit")).toThrow("非空数组")
    expect(() => parseHealthSections([], "audit")).toThrow("不能为空数组")
    expect(() => parseHealthSections(["a", "b", "c", "d", "e", "f"], "audit")).toThrow("最多包含")
    expect(() => parseHealthSections([123], "audit")).toThrow("非法")
    expect(() => parseHealthSections(["bad_section"], "audit")).toThrow("非法")
    expect(parseHealthSections(["drafts", "drafts", "emotion"], "audit")).toEqual(["drafts", "emotion"])
  })

  it("parseAuditHealthParams enforces volume/range exclusion and chapterStart<=chapterEnd", () => {
    expect(() => parseAuditHealthParams({ volume: 1, chapterStart: 2 }, "audit")).toThrow("互斥")
    expect(() => parseAuditHealthParams({ volume: 1, chapterEnd: 5 }, "audit")).toThrow("互斥")
    expect(() => parseAuditHealthParams({ chapterStart: 10, chapterEnd: 2 }, "audit")).toThrow("不能大于")

    const valid = parseAuditHealthParams(
      { currentChapter: 8, sections: ["canonRisk"], topK: 5, includeDetails: true, emotionBreakerThreshold: -4 },
      "audit",
    )
    expect(valid).toEqual({
      explicitCurrentChapter: 8,
      chapterStart: undefined,
      chapterEnd: undefined,
      volume: undefined,
      sectionsRequested: ["canonRisk"],
      topK: 5,
      includeDetails: true,
      emotionBreakerThreshold: -4,
    })
  })

  it("loadHealthSources degrades gracefully on every loader failure and skips unrequested sources", async () => {
    const signals: HealthTriggerBuckets["degradedSignals"] = []
    const failingDeps = makeDeps({
      listChapters: async () => {
        throw new Error("chapters err")
      },
      loadOutlineModel: async () => {
        throw new Error("outline err")
      },
      loadForeshadowing: async () => {
        throw new Error("fs err")
      },
      loadStatus: async () => {
        throw new Error("status err")
      },
      loadSubplotBoard: async () => {
        throw new Error("subplot err")
      },
      loadEmotionLedger: async () => {
        throw new Error("emotion err")
      },
      loadEmotionalArcs: async () => {
        throw new Error("arcs err")
      },
      listDrafts: async () => {
        throw new Error("drafts err")
      },
    })

    const allWanted = new Set(["foreshadowing", "chaseDebt", "emotion", "drafts", "canonRisk"] as const)
    const loaded = await loadHealthSources("/proj", allWanted, undefined, 1, failingDeps, signals)
    expect(loaded.chapters).toEqual([])
    expect(loaded.outlineLoaded.model).toBeNull()
    expect(signals).toHaveLength(8)

    const onlyCanon = new Set(["canonRisk"] as const)
    const minimalSignals: HealthTriggerBuckets["degradedSignals"] = []
    await loadHealthSources("/proj", onlyCanon, 5, undefined, failingDeps, minimalSignals)
    expect(minimalSignals).toHaveLength(0)
  })
})

describe("phase3-read-tools-health — window resolver & section collectors", () => {
  it("resolveHealthChapterWindow handles volume w/ and w/o model, range boundaries, draft chapter skip, and auto max calculation", () => {
    const missingModelSignals: HealthTriggerBuckets["degradedSignals"] = []
    const emptyLoaded = {
      chapters: [
        { name: "draft-001.md", path: "/p/draft-001.md" },
        { name: "notes.md", path: "/p/notes.md" },
        { name: "chapter-003.md", path: "/p/chapter-003.md" },
      ],
      outlineLoaded: { model: null },
      foreshadowingStore: { items: [{ id: "1", name: "a", description: "", status: "planted", plantedChapter: 4, advancedChapters: [], relatedCharacters: [], relatedEvents: [], notes: "" }], lastUpdated: "" } as ForeshadowingStore,
      foreshadowingLoadedOk: true,
      sessionStatus: {
        current_task: { chapter_number: 6, task_id: "t1", goal: "g", started_at: "x" },
      } as unknown as NovelSessionStatus,
      subplotBoard: { items: [], lastUpdated: "" },
      subplotBoardLoadedOk: true,
      emotionLedger: { entries: [], lastUpdated: "" },
      emotionalArcs: { beats: [], lastUpdated: "" },
      drafts: [{ id: "d1", chapterName: "第7章", content: "c", createdAt: 1, status: "draft" } as ChapterDraft],
    }

    const resNoModel = resolveHealthChapterWindow(emptyLoaded, 1, undefined, undefined, undefined, missingModelSignals)
    expect(missingModelSignals).toHaveLength(1)
    expect(resNoModel.effectiveCurrentChapter).toBe(7)
    expect(resNoModel.chapterInWindow(null)).toBe(false)
    expect(resNoModel.chapterInWindow(3)).toBe(false)

    const outlineModel: OutlineModel = {
      schemaVersion: 2,
      volumes: [
        {
          number: 1,
          title: "第一卷",
          arc: "",
          chapters: [
            {
              id: "v01c001",
              volume: 1,
              chapter: 1,
              title: "一",
              pov: "",
              arc: "",
              entities: [],
              foreshadow: { plant: [], payoff: [] },
              constraints: [],
              prose: { goal: "", scenes: [], emotion: "" },
              updatedAt: "",
            },
            {
              id: "v01c002",
              volume: 1,
              chapter: 2,
              title: "二",
              pov: "",
              arc: "",
              entities: [],
              foreshadow: { plant: [], payoff: [] },
              constraints: [],
              prose: { goal: "", scenes: [], emotion: "" },
              updatedAt: "",
            },
          ],
        },
        {
          number: 2,
          title: "第二卷",
          arc: "",
          chapters: [
            {
              id: "v02c010",
              volume: 2,
              chapter: 10,
              title: "十",
              pov: "",
              arc: "",
              entities: [],
              foreshadow: { plant: [], payoff: [] },
              constraints: [],
              prose: { goal: "", scenes: [], emotion: "" },
              updatedAt: "",
            },
          ],
        },
      ],
      updatedAt: "",
    }
    const modelSignals: HealthTriggerBuckets["degradedSignals"] = []
    const resVol2 = resolveHealthChapterWindow(
      { ...emptyLoaded, outlineLoaded: { model: outlineModel } },
      2,
      undefined,
      undefined,
      undefined,
      modelSignals,
    )
    expect(resVol2.effectiveCurrentChapter).toBe(10)
    expect(resVol2.chapterInWindow(10)).toBe(true)
    expect(resVol2.chapterInWindow(1)).toBe(false)

    const rangeRes = resolveHealthChapterWindow(emptyLoaded, undefined, 3, 9, undefined, [])
    expect(rangeRes.effectiveCurrentChapter).toBe(9)
    expect(rangeRes.chapterInWindow(2)).toBe(false)
    expect(rangeRes.chapterInWindow(10)).toBe(false)
    expect(rangeRes.chapterInWindow(5)).toBe(true)
  })

  it("collectForeshadowingHealth covers filtering, debt tie-breaking, P2 warning vs P0 critical, and includeDetails", () => {
    const store: ForeshadowingStore = {
      items: [
        { id: "fs_b", name: "B", description: "描述B", status: "planted", plantedChapter: 1, horizon: "micro", advancedChapters: [], relatedCharacters: [], relatedEvents: [], notes: "" },
        { id: "fs_a", name: "A", description: "描述A", status: "planted", plantedChapter: 1, horizon: "micro", advancedChapters: [], relatedCharacters: [], relatedEvents: [], notes: "" },
        { id: "fs_w", name: "W", description: "描述W", status: "planted", plantedChapter: 8, advancedChapters: [], relatedCharacters: [], relatedEvents: [], notes: "" },
        { id: "fs_out", name: "OUT", description: "外", status: "resolved", plantedChapter: 30, advancedChapters: [31], resolvedChapter: 32, relatedCharacters: [], relatedEvents: [], notes: "" },
      ],
      lastUpdated: "",
    }
    const buckets1 = emptyBuckets()
    const inWin = (ch: number | null | undefined) => ch !== null && ch !== undefined && ch >= 1 && ch <= 25
    const criticalSummary = collectForeshadowingHealth(store, true, inWin, 25, 10, true, buckets1)
    expect(criticalSummary.total).toBe(3)
    expect(criticalSummary.topItems[0]?.description).toBeDefined()
    expect(buckets1.p0Triggers.length).toBe(1)

    // Issue #112/#104-1: unscheduled legacy items emit informational hint without tripping P0 critical
    const legacyStore: ForeshadowingStore = {
      items: [
        { id: "fs_legacy", name: "旧伏笔", description: "未排期", status: "planted", plantedChapter: 1, advancedChapters: [], relatedCharacters: [], relatedEvents: [], notes: "" },
      ],
      lastUpdated: "",
    }
    const legacyBuckets = emptyBuckets()
    const legacySummary = collectForeshadowingHealth(legacyStore, true, inWin, 25, 10, false, legacyBuckets)
    expect(legacySummary.unscheduledCount).toBe(1)
    expect(legacyBuckets.p0Triggers.length).toBe(0)

    const warnStore: ForeshadowingStore = {
      items: [
        { id: "fs_w1", name: "W1", description: "d", status: "advanced", plantedChapter: 1, horizon: "micro", advancedChapters: [2], relatedCharacters: [], relatedEvents: [], notes: "" },
      ],
      lastUpdated: "",
    }
    const buckets2 = emptyBuckets()
    const warnSummary = collectForeshadowingHealth(warnStore, false, () => true, 12, 10, false, buckets2)
    expect(warnSummary.warningCount).toBeGreaterThan(0)
    expect(warnSummary.topItems[0]?.description).toBeUndefined()
    expect(buckets2.p2Triggers.length).toBe(1)
  })

  it("collectChaseDebtHealth covers overdue/dormant/paused subplots, overdue/active chase debts, sort ties, and includeDetails", () => {
    const sessionStatus = {
      chase_debt: {
        debts: [
          { id: "d1", debt_type: "timeline", status: "active", source_chapter: 1, due_chapter: 3, current_amount: 5, ref: "refs-1" },
          { id: "d2", debt_type: "emotion", status: "overdue", source_chapter: 2, due_chapter: 8, current_amount: 10 },
          { id: "d3", debt_type: "promise", status: "active", source_chapter: 5, due_chapter: 20, current_amount: Number.NaN },
          { id: "d4", debt_type: "promise", status: "settled", source_chapter: 1, due_chapter: 2, current_amount: 99 },
          { id: "d_out", debt_type: "promise", status: "active", source_chapter: 50, due_chapter: 55, current_amount: 50 },
        ],
      },
    } as unknown as NovelSessionStatus

    const subplotBoard: SubplotBoardStore = {
      items: [
        { id: "sp1", title: "过期且休眠", status: "active", startChapter: 1, lastSeenChapter: 2, targetResolutionChapter: 5, relatedCharacters: [], summary: "s1", progress: [], notes: "" },
        { id: "sp2", title: "暂停支线", status: "paused", startChapter: 3, relatedCharacters: [], summary: "s2", progress: [], notes: "" },
        { id: "sp3", title: "已废弃", status: "active", startChapter: 2, abandoned: true, relatedCharacters: [], summary: "s3", progress: [], notes: "" },
        { id: "sp4", title: "界外", status: "active", startChapter: 99, relatedCharacters: [], summary: "s4", progress: [], notes: "" },
      ],
      lastUpdated: "",
    }
    const buckets = emptyBuckets()
    const inWin = (ch: number | null | undefined) => ch !== null && ch !== undefined && ch <= 30
    const res = collectChaseDebtHealth(sessionStatus, subplotBoard, true, inWin, 10, 10, true, buckets)
    expect(res.activeDebts).toBe(3)
    expect(res.overdueDebts).toBe(2)
    expect(res.activeSubplots).toBe(1)
    expect(res.pausedSubplots).toBe(1)
    expect(res.overdueSubplots).toBe(1)
    expect(res.dormantSubplots).toBe(1)
    expect(res.topDebts.find((d) => d.id === "d1")?.ref).toBe("refs-1")
    expect(res.topSubplots[0]?.summary).toBe("s1")
    expect(buckets.p2Triggers).toHaveLength(1)
  })

  it("collectEmotionHealth & collectDraftsHealth cover window filter, breaker states, draft urgencies, and details", () => {
    const emptyBuckets1 = emptyBuckets()
    const emptyEmo = collectEmotionHealth(
      { entries: [], lastUpdated: "" },
      { beats: [], lastUpdated: "" },
      false,
      () => true,
      -5,
      5,
      false,
      emptyBuckets1,
    )
    expect(emptyEmo.lowestNetValue).toBeNull()
    expect(emptyEmo.recentArcBeats).toBeUndefined()

    const ledger: EmotionLedgerStore = {
      entries: [
        {
          characterName: "林澈",
          netValue: -4.2,
          valence: -2,
          arousal: 1,
          dominance: -1,
          lastUpdatedChapter: 1,
          history: [{ chapter: 4, event: "压抑", delta: -1 }],
        },
        {
          characterName: "界外",
          netValue: -8,
          valence: -5,
          arousal: 2,
          dominance: -2,
          lastUpdatedChapter: 99,
          history: [],
        },
      ],
      lastUpdated: "",
    } as unknown as EmotionLedgerStore
    const arcs: EmotionalArcStore = {
      beats: [
        { character: "陈砚", chapterNumber: 2, emotion: "压抑", intensity: 0.6, trigger: "挫折", notes: "b1" },
        { character: "林晚", chapterNumber: 4, emotion: "绝望", intensity: 0.9, trigger: "失踪", notes: "b2" },
        { character: "林晚", chapterNumber: 50, emotion: "决意", intensity: 1, trigger: "收官", notes: "out" },
      ],
      lastUpdated: "",
    }
    const armedBuckets = emptyBuckets()
    const armedEmo = collectEmotionHealth(
      ledger,
      arcs,
      true,
      (ch) => ch !== null && ch !== undefined && ch <= 10,
      -5,
      5,
      true,
      armedBuckets,
    )
    expect(armedEmo.trackedCharacters).toBe(1)
    expect(armedEmo.arcBeatCount).toBe(2)
    expect(armedEmo.recentArcBeats?.[0]?.chapterNumber).toBe(4)

    const drafts: ChapterDraft[] = [
      { id: "d_blocked", chapterName: "第1章", content: "1", createdAt: 100, status: "draft", adoptionGate: { status: "blocked" }, revisionRound: 2 },
      { id: "d_manual", chapterName: "第2章", content: "2", createdAt: 200, status: "draft", adoptionGate: { status: "manual_review" }, revisionRound: 1 },
      { id: "d_partial", chapterName: "第3章", content: "3", createdAt: 300, status: "draft", partial: true, revisionRound: 3 },
      { id: "d_unassessed", chapterName: "第4章", content: "4", createdAt: 400, status: "draft", adoptionGate: { status: "unassessed" } },
      { id: "d_out", chapterName: "第99章", content: "99", createdAt: 500, status: "draft" },
    ]
    const draftBuckets0 = emptyBuckets()
    const draftRes = collectDraftsHealth(
      drafts,
      true,
      (ch) => ch !== null && ch !== undefined && ch <= 10,
      10,
      true,
      draftBuckets0,
    )
    expect(draftRes.blockedCount).toBe(1)
    expect(draftRes.manualReviewCount).toBe(1)
    expect(draftRes.partialCount).toBe(1)
    expect(draftRes.unassessedCount).toBe(1)
    expect(draftRes.maxRevisionRound).toBe(3)
    expect(draftRes.topDrafts[0]?.chars).toBe(1)
    expect(draftBuckets0.p0Triggers).toHaveLength(1)

    const p1DraftBuckets = emptyBuckets()
    collectDraftsHealth(
      [{ id: "dp", chapterName: "第1章", content: "p", createdAt: 1, status: "draft", partial: true }],
      false,
      () => true,
      10,
      false,
      p1DraftBuckets,
    )
    expect(p1DraftBuckets.p1Triggers).toHaveLength(1)
  })

  it("collectCanonRiskHealth handles effectiveCurrentChapter=0, engine_error/data_gap, window filtering, P0 vs P1, and details", async () => {
    const emptyBuckets0 = emptyBuckets()
    const zeroChap = await collectCanonRiskHealth("/proj", 0, false, () => true, 10, false, makeDeps(), emptyBuckets0)
    expect(zeroChap.checkedChapter).toBeNull()
    expect(zeroChap.errorCount).toBe(0)

    const findings: NovelReviewResult[] = [
      { type: "continuity", severity: "warning", message: "engine crashed", evidence: "engine_error", suggestion: "" },
      { type: "continuity", severity: "info", message: "off window", evidence: "ok", suggestion: "", continuityMeta: { chapter: 99, subtype: "timeline" } },
      { type: "continuity", severity: "warning", message: "warn-b", evidence: "data_gap", suggestion: "补全数据", continuityMeta: { chapter: 3, subtype: "data_gap" } },
      { type: "continuity", severity: "info", message: "info-a", evidence: "ev", suggestion: "参考", continuityMeta: { chapter: 4 } },
    ] as NovelReviewResult[]

    const warnBuckets = emptyBuckets()
    const warnRes = await collectCanonRiskHealth(
      "/proj",
      5,
      true,
      (ch) => ch !== null && ch !== undefined && ch <= 10,
      10,
      true,
      makeDeps({ runContinuityPreflight: async () => findings }),
      warnBuckets,
    )
    expect(warnRes.warningCount).toBe(1)
    expect(warnRes.infoCount).toBe(1)
    expect(warnRes.dataGapCount).toBe(1)
    expect(warnBuckets.degradedSignals).toHaveLength(1)
    expect(warnBuckets.p1Triggers).toHaveLength(1)
    expect(warnRes.topFindings[0]?.evidence).toBe("data_gap")

    const fullRun = await runAuditLongformHealth(
      "/proj",
      { currentChapter: 5, sections: ["canonRisk"], includeDetails: true },
      makeDeps({
        runContinuityPreflight: async () => [
          { type: "continuity", severity: "error", message: "致命冲突", evidence: "e", suggestion: "改" } as NovelReviewResult,
        ],
      }),
    )
    expect(fullRun.overallStatus).toBe("at_risk")
    expect(fullRun.sections.canonRisk?.p0Blocked).toBe(true)

    const healthyRun = await runAuditLongformHealth("/proj", { currentChapter: 1, sections: ["canonRisk"] }, makeDeps())
    expect(healthyRun.overallStatus).toBe("healthy")
  })

  it("W28: 补齐无窗口过滤、草稿后缀跳过、非数组防御、排序平局、armed 预警与无章号草稿分支", async () => {
    // resolveHealthChapterWindow: 无窗口过滤 + .draft.md 跳过 + 非数组 foreshadowing + 无章号草稿
    const malformedFs = { items: null, lastUpdated: undefined } as unknown as ForeshadowingStore
    const noFilterRes = resolveHealthChapterWindow(
      {
        chapters: [
          { name: "chapter-005.draft.md", path: "/p/chapter-005.draft.md" },
          { name: "chapter-002.md", path: "/p/chapter-002.md" },
        ],
        outlineLoaded: { model: null },
        foreshadowingStore: malformedFs,
        foreshadowingLoadedOk: true,
        sessionStatus: null,
        subplotBoard: { items: [], lastUpdated: "" },
        subplotBoardLoadedOk: true,
        emotionLedger: { entries: [], lastUpdated: "" },
        emotionalArcs: { beats: [], lastUpdated: "" },
        drafts: [{ id: "d_no_num", chapterName: "序言", content: "c", createdAt: 1, status: "draft" } as ChapterDraft],
      },
      undefined,
      undefined,
      undefined,
      undefined,
      [],
    )
    expect(noFilterRes.hasWindowFilter).toBe(false)
    expect(noFilterRes.chapterInWindow(null)).toBe(true)
    expect(noFilterRes.effectiveCurrentChapter).toBe(2)

    // collectForeshadowingHealth: 非数组 items 与 undefined lastUpdated
    const fsBuckets = emptyBuckets()
    const fsEmpty = collectForeshadowingHealth(malformedFs, false, () => true, 10, 5, false, fsBuckets)
    expect(fsEmpty.total).toBe(0)

    // collectChaseDebtHealth: 非数组 subplotBoard.items
    const cdMalformed = collectChaseDebtHealth(
      null,
      { items: null, lastUpdated: "" } as unknown as SubplotBoardStore,
      false,
      () => true,
      10,
      5,
      false,
      emptyBuckets(),
    )
    expect(cdMalformed.activeSubplots).toBe(0)

    // collectChaseDebtHealth: 非逾期债务同额 id 排序 + 支线四象限 score / startChapter / id 平局 + includeDetails=false
    const tieStatus = {
      chase_debt: {
        debts: [
          { id: "debt_b", debt_type: "promise", status: "active", source_chapter: 1, due_chapter: 20, current_amount: 10 },
          { id: "debt_a", debt_type: "promise", status: "active", source_chapter: 2, due_chapter: 25, current_amount: 10 },
          { id: "debt_over", debt_type: "timeline", status: "overdue", source_chapter: 1, due_chapter: 3, current_amount: 5 },
        ],
      },
    } as unknown as NovelSessionStatus
    const quadSubplots: SubplotBoardStore = {
      items: [
        { id: "sp_neither", title: "正常", status: "active", startChapter: 9, lastSeenChapter: 10, targetResolutionChapter: 30, relatedCharacters: [], summary: "s", progress: [], notes: "" },
        { id: "sp_dorm", title: "仅休眠", status: "active", startChapter: 1, lastSeenChapter: 1, targetResolutionChapter: 30, relatedCharacters: [], summary: "s", progress: [], notes: "" },
        { id: "sp_over", title: "仅逾期", status: "active", startChapter: 8, lastSeenChapter: 10, targetResolutionChapter: 5, relatedCharacters: [], summary: "s", progress: [], notes: "" },
        { id: "sp_both_b", title: "双中B", status: "active", startChapter: 1, lastSeenChapter: 1, targetResolutionChapter: 4, relatedCharacters: [], summary: "s", progress: [], notes: "" },
        { id: "sp_both_a", title: "双中A", status: "active", startChapter: 1, lastSeenChapter: 1, targetResolutionChapter: 4, relatedCharacters: [], summary: "s", progress: [], notes: "" },
        { id: "sp_both_c", title: "双中C", status: "active", startChapter: 2, lastSeenChapter: 2, targetResolutionChapter: 4, relatedCharacters: [], summary: "s", progress: [], notes: "" },
      ],
      lastUpdated: "",
    }
    const cdRes = collectChaseDebtHealth(tieStatus, quadSubplots, false, () => true, 10, 10, false, emptyBuckets())
    expect(cdRes.topDebts.map((d) => d.id)).toEqual(["debt_over", "debt_a", "debt_b"])
    expect(cdRes.topSubplots.map((s) => s.id)).toEqual([
      "sp_both_a",
      "sp_both_b",
      "sp_both_c",
      "sp_over",
      "sp_dorm",
      "sp_neither",
    ])
    expect(cdRes.topSubplots[0]?.summary).toBeUndefined()

    // collectEmotionHealth: 非数组 entries/beats + undefined lastUpdated
    const malformedEmo = collectEmotionHealth(
      { entries: null, lastUpdated: undefined } as unknown as EmotionLedgerStore,
      { beats: null, lastUpdated: "" } as unknown as EmotionalArcStore,
      false,
      () => true,
      -5,
      5,
      false,
      emptyBuckets(),
    )
    expect(malformedEmo.trackedCharacters).toBe(0)

    // collectEmotionHealth: armed 熔断预警（threshold <= netValue < threshold + 0.3）+ 非数组 history
    const armedBuckets = emptyBuckets()
    const armedLedger = {
      entries: [
        {
          characterName: "林澈",
          netValue: -4.85,
          valence: -2,
          arousal: 1,
          dominance: -1,
          lastUpdatedChapter: 3,
          history: null,
        },
      ],
      lastUpdated: "",
    } as unknown as EmotionLedgerStore
    const armedRes = collectEmotionHealth(armedLedger, { beats: [], lastUpdated: "" }, false, () => true, -5, 5, false, armedBuckets)
    expect(armedRes.breakerStatus).toBe("armed")
    expect(armedRes.topDebtCharacters[0]?.historyCount).toBe(0)
    expect(armedBuckets.p2Triggers).toEqual(["P2:emotion_circuit_breaker_armed(threshold=-5)"])

    // collectDraftsHealth: 已通过门控草稿（urgency=2, needsReview=false）+ 无章号 + 同 createdAt 按 id 排序
    const draftRes = collectDraftsHealth(
      [
        { id: "d_pass_b", chapterName: "楔子", content: "b", createdAt: 500, status: "draft", adoptionGate: { status: "passed" } },
        { id: "d_pass_a", chapterName: "尾声", content: "a", createdAt: 500, status: "draft", adoptionGate: { status: "passed" } },
        { id: "d_un", chapterName: "第1章", content: "u", createdAt: 100, status: "draft", adoptionGate: { status: "unassessed" } },
      ],
      false,
      () => true,
      10,
      false,
      emptyBuckets(),
    )
    expect(draftRes.needsGateReviewCount).toBe(1)
    expect(draftRes.topDrafts.map((d) => d.draftId)).toEqual(["d_un", "d_pass_a", "d_pass_b"])
    expect(draftRes.topDrafts[1]?.chapterNumber).toBeNull()

    // collectCanonRiskHealth: 同 severity 按 message 字典序排序
    const canonRes = await collectCanonRiskHealth(
      "/proj",
      3,
      false,
      () => true,
      10,
      false,
      makeDeps({
        runContinuityPreflight: async () => [
          { type: "continuity", severity: "warning", message: "z-warn", evidence: "e1", suggestion: "" } as NovelReviewResult,
          { type: "continuity", severity: "warning", message: "a-warn", evidence: "e2", suggestion: "" } as NovelReviewResult,
        ],
      }),
      emptyBuckets(),
    )
    expect(canonRes.topFindings.map((f) => f.message)).toEqual(["a-warn", "z-warn"])
  })
})
