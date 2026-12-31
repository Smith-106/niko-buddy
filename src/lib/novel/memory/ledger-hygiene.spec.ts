// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest"
import type { OutlineModel } from "../planning/outline-model"
import type { ForeshadowingStore } from "../planning/foreshadowing-tracker"
import type { ResourceLedgerStore } from "./resource-ledger"
import type { SourceTaintLedger } from "./source-taint-tracker"
import {
  auditLedgerHygiene,
  repairLedgerHygiene,
  validateChapterSnapshotSanity,
  type LedgerHygieneDeps,
} from "./ledger-hygiene"

function makeOutlineModel(): OutlineModel {
  return {
    schemaVersion: 2,
    updatedAt: "2026-12-29T00:00:00.000Z",
    volumes: [
      {
        number: 1,
        title: "第一卷",
        arc: "起势",
        chapters: [1, 30].map((ch) => ({
          id: `v01c${String(ch).padStart(3, "0")}`,
          volume: 1,
          chapter: ch,
          title: `第${ch}章`,
          pov: "林渊",
          arc: "",
          entities: [],
          foreshadow: { plant: [], payoff: [] },
          constraints: [],
          prose: { goal: "", scenes: [], emotion: "" },
          updatedAt: "",
        })),
      },
      {
        number: 2,
        title: "第二卷",
        arc: "中盘",
        chapters: [31, 75].map((ch) => ({
          id: `v02c${String(ch).padStart(3, "0")}`,
          volume: 2,
          chapter: ch,
          title: `第${ch}章`,
          pov: "林渊",
          arc: "",
          entities: [],
          foreshadow: { plant: [], payoff: [] },
          constraints: [],
          prose: { goal: "", scenes: [], emotion: "" },
          updatedAt: "",
        })),
      },
      {
        number: 3,
        title: "第三卷",
        arc: "破局",
        chapters: [76, 120].map((ch) => ({
          id: `v03c${String(ch).padStart(3, "0")}`,
          volume: 3,
          chapter: ch,
          title: `第${ch}章`,
          pov: "林渊",
          arc: "",
          entities: [],
          foreshadow: { plant: [], payoff: [] },
          constraints: [],
          prose: { goal: "", scenes: [], emotion: "" },
          updatedAt: "",
        })),
      },
    ],
  }
}

function makeDeps(overrides: Partial<LedgerHygieneDeps> = {}): LedgerHygieneDeps {
  return {
    listChapters: vi.fn(async () => [
      { name: "第74章.md", path: "/book/QM/chapters/第74章.md" },
      { name: "第75章.md", path: "/book/QM/chapters/第75章.md" },
    ]),
    loadSourceTaint: vi.fn(async (): Promise<SourceTaintLedger> => ({ version: 1, entries: {} })),
    compactSourceTaint: vi.fn(async () => ({
      compacted: false,
      entriesChecked: 0,
      summariesStripped: 0,
      labelsStripped: 0,
      bytesBefore: 0,
      bytesAfter: 0,
    })),
    compactPromotions: vi.fn(async () => ({
      compacted: false,
      recordsBefore: 0,
      recordsAfter: 0,
      prunedCount: 0,
      bytesBefore: 0,
      bytesAfter: 0,
    })),
    rebindSourceTaint: vi.fn(async () => true),
    pruneDeletedSourceTaint: vi.fn(async () => true),
    loadResources: vi.fn(async (): Promise<ResourceLedgerStore> => ({ entries: [], lastUpdated: "" })),
    saveResources: vi.fn(async () => {}),
    loadForeshadowing: vi.fn(async (): Promise<ForeshadowingStore> => ({ items: [], lastUpdated: "" })),
    saveForeshadowing: vi.fn(async () => {}),
    loadOutline: vi.fn(async () => ({
      model: makeOutlineModel(),
      path: "/book/.novel/outline-model.json",
      migratedFrom: null,
    })),
    loadCharacters: vi.fn(async () => ({ characters: [], lastUpdated: "" })),
    listEntities: vi.fn(async () => []),
    readRawFile: vi.fn(async () => {
      const err = new Error("ENOENT: no such file or directory") as NodeJS.ErrnoException
      err.code = "ENOENT"
      throw err
    }),
    listCommittedSnapshots: vi.fn(async () => []),
    loadCommittedSnapshot: vi.fn(async () => null),
    ...overrides,
  }
}

describe("Issue #156.1: validateChapterSnapshotSanity", () => {
  it("accepts a clean valid snapshot", () => {
    const res = validateChapterSnapshotSanity(
      {
        chapterNumber: 75,
        summary: "林渊在北境寒潭突破瓶颈，夺回残缺律尺。",
        characters: ["林渊", "裴玄度"],
        events: ["北境寒潭突破"],
        characterStateChanges: ["林渊：灵力恢复，右臂旧伤愈合"],
        characterDetails: {
          林渊: { identity: "主角", faction: "散修", goals: "破局", arcChange: "稳固境界" },
        },
      },
      {
        expectedChapterNumber: 75,
        knownLivingCharacters: ["林渊", "裴玄度"],
        registeredEntities: ["林渊", "裴玄度"],
      },
    )
    expect(res.ok).toBe(true)
    expect(res.blockingIssues).toEqual([])
    expect(res.chapterNumber).toBe(75)
  })

  it("rejects malformed JSON, non-object, invalid/mismatched chapterNumber, and oversized payloads", () => {
    expect(validateChapterSnapshotSanity("{bad-json").blockingIssues[0]?.code).toBe("MALFORMED_JSON")
    expect(validateChapterSnapshotSanity([]).blockingIssues[0]?.code).toBe("INVALID_SNAPSHOT_SHAPE")
    expect(validateChapterSnapshotSanity({ chapterNumber: 0, summary: "有效摘要" }).blockingIssues[0]?.code).toBe(
      "INVALID_CHAPTER_NUMBER",
    )
    expect(
      validateChapterSnapshotSanity({ chapterNumber: 5, summary: "有效摘要" }, { expectedChapterNumber: 6 })
        .blockingIssues[0]?.code,
    ).toBe("CHAPTER_NUMBER_MISMATCH")
    expect(
      validateChapterSnapshotSanity(
        { chapterNumber: 1, summary: "x".repeat(2048) },
        { maxPayloadBytes: 512 },
      ).blockingIssues[0]?.code,
    ).toBe("OVERSIZED_PAYLOAD")
  })

  it("blocks hollow snapshots (empty/placeholder summary or all 5 empty detail maps)", () => {
    const emptySummary = validateChapterSnapshotSanity({ chapterNumber: 75, summary: "  " })
    expect(emptySummary.ok).toBe(false)
    expect(emptySummary.blockingIssues.some((i) => i.code === "HOLLOW_SNAPSHOT")).toBe(true)

    const placeholder = validateChapterSnapshotSanity({ chapterNumber: 75, summary: "TODO" })
    expect(placeholder.ok).toBe(false)

    const hollowDetails = validateChapterSnapshotSanity({
      chapterNumber: 75,
      summary: "第75章表面摘要",
      characters: ["林渊"],
      characterDetails: {},
      locationDetails: {},
      organizationDetails: {},
      itemDetails: {},
      eventDetails: {},
    })
    expect(hollowDetails.ok).toBe(false)
    expect(hollowDetails.blockingIssues.some((i) => i.code === "HOLLOW_DETAIL_FIELDS")).toBe(true)
  })

  it("blocks living character status contaminated with death keywords while allowing corroborated deaths and #216-1 non-death idioms", () => {
    // #216-1: 濒死/誓死/起死回生属于非死亡中文习语，不应被误判为死亡污染
    const survivalIdioms = validateChapterSnapshotSanity(
      {
        chapterNumber: 75,
        summary: "林渊险死还生，副将誓死追随。",
        characterStateChanges: [
          "林渊：濒死挣扎，靠副符吊命存活",
          "裴玄度：誓死追随林渊突围",
          "沈青：服下秘药起死回生",
        ],
      },
      { knownLivingCharacters: ["林渊", "裴玄度", "沈青"] },
    )
    expect(survivalIdioms.ok).toBe(true)

    const witnessDeath = validateChapterSnapshotSanity(
      {
        chapterNumber: 75,
        summary: "裴玄度勘验案发现场。",
        characterStateChanges: ["裴玄度：目睹死尸后心神震荡"],
      },
      { knownLivingCharacters: ["裴玄度"] },
    )
    expect(witnessDeath.ok).toBe(false)
    expect(
      witnessDeath.blockingIssues.some((i) => i.code === "LIVING_CHARACTER_DEATH_WORD_CONTAMINATION"),
    ).toBe(true)

    const uncorroborated = validateChapterSnapshotSanity(
      {
        chapterNumber: 75,
        summary: "林渊与反派交锋。",
        characterStateChanges: ["林渊：死亡"],
        events: ["林渊与反派交手后退走"],
      },
      { knownLivingCharacters: ["林渊"] },
    )
    expect(uncorroborated.ok).toBe(false)

    const corroborated = validateChapterSnapshotSanity(
      {
        chapterNumber: 75,
        summary: "反派甲战死。",
        characterStateChanges: ["反派甲：阵亡"],
        events: ["反派甲在黑风崖阵亡"],
      },
      { knownLivingCharacters: ["反派甲"] },
    )
    expect(corroborated.ok).toBe(true)
  })

  it("blocks contradictory entity deltas, unregistered entities, and markdown fence residue", () => {
    const contradictory = validateChapterSnapshotSanity(
      {
        chapterNumber: 12,
        summary: "冲突状态测试。",
        characterStateChanges: ["周守业：存活脱困", "周守业：阵亡"],
        events: ["周守业阵亡"],
      },
      { allowUnverifiedDeaths: true },
    )
    expect(contradictory.ok).toBe(false)
    expect(contradictory.blockingIssues.some((i) => i.code === "CONTRADICTORY_ENTITY_DELTA")).toBe(true)

    const unregistered = validateChapterSnapshotSanity(
      {
        chapterNumber: 12,
        summary: "神秘新角色登场。",
        characters: ["林渊", "未登记路人甲"],
      },
      { registeredEntities: ["林渊"] },
    )
    expect(unregistered.ok).toBe(false)
    expect(unregistered.blockingIssues.some((i) => i.code === "UNREGISTERED_ENTITY")).toBe(true)

    const declaredNew = validateChapterSnapshotSanity(
      {
        chapterNumber: 12,
        summary: "神秘新角色登场。",
        characters: ["林渊", "新角色乙"],
        entityIsNew: { 新角色乙: true },
      },
      { registeredEntities: ["林渊"] },
    )
    expect(declaredNew.ok).toBe(true)

    const noise = validateChapterSnapshotSanity({
      chapterNumber: 12,
      summary: "```json\n残留围栏",
    })
    expect(noise.ok).toBe(false)
    expect(noise.blockingIssues.some((i) => i.code === "LEGACY_NOISE_RESIDUE")).toBe(true)
  })

  it("Issue #191.4: requires same-clause tight-window death corroboration and rejects negated/unrelated deaths", () => {
    // 跨事件共现（林渊在事件1，反派战死在事件2）绝不可佐证林渊死亡
    const crossEvent = validateChapterSnapshotSanity(
      {
        chapterNumber: 75,
        summary: "林渊救下村民，反派刺客坠崖战死。",
        characterStateChanges: ["林渊：死亡"],
        events: ["林渊在寒潭救下村民", "魔教刺客甲在黑风崖战死"],
      },
      { knownLivingCharacters: ["林渊"] },
    )
    expect(crossEvent.ok).toBe(false)
    expect(crossEvent.blockingIssues.some((i) => i.code === "LIVING_CHARACTER_DEATH_WORD_CONTAMINATION")).toBe(true)

    // 同句不同分句共现也不得误佐证
    const crossClause = validateChapterSnapshotSanity(
      {
        chapterNumber: 75,
        summary: "林渊疗伤，反派战死。",
        characterStateChanges: ["林渊：死亡"],
        events: ["林渊在寒潭疗伤，魔教刺客甲战死"],
      },
      { knownLivingCharacters: ["林渊"] },
    )
    expect(crossClause.ok).toBe(false)

    // 否定/濒死/误以为语境不得作为确认死亡佐证
    for (const negEvent of [
      "林渊在黑风崖险些身亡",
      "众人误以为林渊身亡",
      "林渊未死于寒潭伏击",
      "林渊没死，趁夜撤离",
    ]) {
      const res = validateChapterSnapshotSanity(
        {
          chapterNumber: 75,
          summary: "林渊脱险。",
          characterStateChanges: ["林渊：身亡"],
          events: [negEvent],
        },
        { knownLivingCharacters: ["林渊"] },
      )
      expect(res.ok).toBe(false)
    }

    // 超出 24 字窗口的远距离共现不得佐证
    const tooFar = validateChapterSnapshotSanity(
      {
        chapterNumber: 75,
        summary: "长事件描述。",
        characterStateChanges: ["林渊：身亡"],
        events: [`林渊${"在北境寒潭外围观察敌军动向并布设警示阵旗整整三个时辰".repeat(2)}阵亡`],
      },
      { knownLivingCharacters: ["林渊"] },
    )
    expect(tooFar.ok).toBe(false)
  })
})

describe("Issue #156.1: auditLedgerHygiene & repairLedgerHygiene", () => {
  it("audits dead taint paths, stale/missing resource audits, cross-volume foreshadowing misalignment, fold conflicts, and hollow snapshots", async () => {
    const foldLines = Array.from({ length: 12 }, (_, idx) =>
      JSON.stringify({
        ts: "2026-12-20T00:00:00Z",
        source: "pre-write-gate",
        chapter: `ch-${idx + 1}`,
        subject: "林渊",
        shouldSide: "在宗门",
        actualSide: "在寒潭",
        resolution: "actual-first",
      }),
    )
    foldLines.push("{broken-jsonl")

    const deps = makeDeps({
      loadSourceTaint: vi.fn(async () => ({
        version: 1 as const,
        entries: {
          "75": {
            chapterNumber: 75,
            path: "/book/wiki/chapters/第75章.md",
            summary: "遗留全文摘要",
            sourceRefs: [{ sourceId: "canon:1", versionOrHash: "v1", label: "遗留全句" }],
            sourceReceiptHash: "abc",
            needs_review: true,
            taintReasons: ["上游正史变更"],
            dirtySources: ["canon:1"],
          },
          "99": {
            chapterNumber: 99,
            path: "/book/QM/chapters/第99章.md",
            sourceRefs: [],
            sourceReceiptHash: "def",
            needs_review: false,
            taintReasons: [],
            dirtySources: [],
          },
        },
      })),
      loadResources: vi.fn(async () => ({
        lastUpdated: "2026-12-01T00:00:00Z",
        entries: [
          {
            item: "白玉律尺",
            currentHolder: "林渊",
            acquiredChapter: 10,
            transferHistory: [],
            currentBalance: 1,
          },
          {
            item: "灵石",
            currentHolder: "林渊",
            acquiredChapter: 1,
            transferHistory: [],
            currentBalance: -5,
            lastAuditedChapter: 63,
          },
          {
            item: "灵石（主）",
            canonicalKey: "灵石",
            currentHolder: "林渊",
            acquiredChapter: 2,
            transferHistory: [],
            currentBalance: 10,
            lastAuditedChapter: 63,
          },
        ],
      })),
      loadForeshadowing: vi.fn(async () => ({
        lastUpdated: "2026-12-01T00:00:00Z",
        items: [
          {
            id: "fs-1",
            name: "北境古阵",
            description: "跨卷大伏笔",
            status: "planted" as const,
            plantedChapter: 20,
            advancedChapters: [15, 25],
            resolvedChapter: 40,
            relatedCharacters: [],
            relatedEvents: [],
            notes: "",
            targetVolume: 2,
            targetPayoffRange: [76, 120] as [number, number],
          },
        ],
      })),
      readRawFile: vi.fn(async () => foldLines.join("\n")),
      listCommittedSnapshots: vi.fn(async () => [75]),
      loadCommittedSnapshot: vi.fn(async () => ({
        chapterId: "chapter-75",
        chapterNumber: 75,
        summary: "第75章空壳",
        characters: ["林渊"],
        locations: [],
        organizations: [],
        items: [],
        events: [],
        characterStateChanges: [],
        relationshipChanges: [],
        knowledgeChanges: [],
        foreshadowingChanges: [],
        newCanonFacts: [],
        timelineEvents: [],
        conflicts: [],
        endingHook: "",
        graphNodes: [],
        graphEdges: [],
        characterDetails: {},
        locationDetails: {},
        organizationDetails: {},
        itemDetails: {},
        eventDetails: {},
      })),
    })

    const report = await auditLedgerHygiene("/book", { deps })
    expect(report.ok).toBe(false)
    expect(report.latestChapter).toBe(75)
    expect(report.domainStats.sourceTaintDeadPaths).toBe(1)
    expect(report.domainStats.sourceTaintNeedsReview).toBe(1)
    expect(report.domainStats.resourceMissingAudit).toBe(1)
    expect(report.domainStats.resourceStaleAudit).toBe(2)
    expect(report.domainStats.foreshadowingMisalignedVolume).toBe(1)
    expect(report.domainStats.foldConflictsTotal).toBe(12)
    expect(report.domainStats.foldConflictsMalformed).toBe(1)
    expect(report.domainStats.snapshotsChecked).toBe(1)

    const codes = new Set(report.findings.map((f) => f.code))
    expect(codes.has("TAINT_DEAD_OR_LEGACY_PATH")).toBe(true)
    expect(codes.has("TAINT_ORPHAN_CHAPTER")).toBe(true)
    expect(codes.has("RESOURCE_NEGATIVE_BALANCE")).toBe(true)
    expect(codes.has("RESOURCE_MISSING_AUDIT_CHAPTER")).toBe(true)
    expect(codes.has("RESOURCE_DUPLICATE_CANONICAL_KEY")).toBe(true)
    expect(codes.has("FORESHADOWING_CROSS_VOLUME_MISALIGNMENT")).toBe(true)
    expect(codes.has("FORESHADOWING_ACTIVE_HAS_RESOLVED_CHAPTER")).toBe(true)
    expect(codes.has("FOLD_CONFLICTS_UNRECONCILED")).toBe(true)
    expect(codes.has("SNAPSHOT_HOLLOW_DETAIL_FIELDS")).toBe(true)
  })

  it("defaults repairLedgerHygiene to dryRun=true (zero writes) and repairs safely via single-writer APIs when dryRun=false", async () => {
    const taintLedger: SourceTaintLedger = {
      version: 1,
      entries: {
        "75": {
          chapterNumber: 75,
          path: "/book/wiki/chapters/第75章.md",
          sourceRefs: [],
          sourceReceiptHash: "abc",
          needs_review: false,
          taintReasons: [],
          dirtySources: [],
        },
        "99": {
          chapterNumber: 99,
          path: "/book/QM/chapters/第99章.md",
          sourceRefs: [],
          sourceReceiptHash: "def",
          needs_review: false,
          taintReasons: [],
          dirtySources: [],
        },
      },
    }
    const resourceStore: ResourceLedgerStore = {
      lastUpdated: "2026-12-01T00:00:00Z",
      entries: [
        {
          item: "白玉律尺",
          currentHolder: "林渊",
          acquiredChapter: 10,
          transferHistory: [{ fromChapter: 45, fromHolder: "师父", toHolder: "林渊" }],
          currentBalance: Number.NaN,
        },
        {
          item: "白玉律尺（副本）",
          canonicalKey: "白玉律尺",
          currentHolder: "林渊",
          acquiredChapter: 12,
          transferHistory: [],
          lastAuditedChapter: 50,
        },
      ],
    }
    const foreshadowStore: ForeshadowingStore = {
      lastUpdated: "2026-12-01T00:00:00Z",
      items: [
        {
          id: "fs-1",
          name: "北境古阵",
          description: "跨卷伏笔",
          status: "planted",
          plantedChapter: 20,
          advancedChapters: [10, 25],
          resolvedChapter: 35,
          relatedCharacters: [],
          relatedEvents: [],
          notes: "",
          targetVolume: 2,
          targetPayoffRange: [76, 120],
        },
      ],
    }
    const deps = makeDeps({
      loadSourceTaint: vi.fn(async () => taintLedger),
      compactSourceTaint: vi.fn(async () => ({
        compacted: true,
        entriesChecked: 2,
        summariesStripped: 1,
        labelsStripped: 2,
        bytesBefore: 1000,
        bytesAfter: 400,
      })),
      compactPromotions: vi.fn(async () => ({
        compacted: true,
        recordsBefore: 519,
        recordsAfter: 200,
        prunedCount: 319,
        bytesBefore: 484000,
        bytesAfter: 160000,
      })),
      loadResources: vi.fn(async () => resourceStore),
      loadForeshadowing: vi.fn(async () => foreshadowStore),
    })

    // 默认 dryRun: true -> 零写盘
    const dryRes = await repairLedgerHygiene("/book", { deps })
    expect(dryRes.dryRun).toBe(true)
    expect(dryRes.totalPlannedChanges).toBeGreaterThan(0)
    expect(dryRes.totalAppliedChanges).toBe(0)
    expect(deps.rebindSourceTaint).not.toHaveBeenCalled()
    expect(deps.saveResources).not.toHaveBeenCalled()
    expect(deps.saveForeshadowing).not.toHaveBeenCalled()

    // dryRun: false + pruneOrphanTaints: true -> 经由各账本单写者 API 落盘
    const applyRes = await repairLedgerHygiene("/book", {
      dryRun: false,
      pruneOrphanTaints: true,
      deps,
    })
    expect(applyRes.dryRun).toBe(false)
    expect(applyRes.totalAppliedChanges).toBeGreaterThan(0)
    expect(deps.rebindSourceTaint).toHaveBeenCalledWith(
      "/book",
      expect.objectContaining({ chapterNumber: 75, newPath: "/book/QM/chapters/第75章.md" }),
    )
    expect(deps.pruneDeletedSourceTaint).toHaveBeenCalledWith("/book", 99, [], expect.any(String))
    expect(deps.saveResources).toHaveBeenCalledTimes(1)
    const savedResources = (deps.saveResources as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as ResourceLedgerStore
    expect(savedResources.entries).toHaveLength(1)
    expect(savedResources.entries[0]?.lastAuditedChapter).toBe(50)
    expect(savedResources.entries[0]?.currentBalance).toBeUndefined()

    expect(deps.saveForeshadowing).toHaveBeenCalledTimes(1)
    const savedForeshadow = (deps.saveForeshadowing as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as ForeshadowingStore
    expect(savedForeshadow.items[0]?.resolvedChapter).toBeUndefined()
    expect(savedForeshadow.items[0]?.advancedChapters).toEqual([25])
    expect(savedForeshadow.items[0]?.targetVolume).toBe(3)
    expect(deps.compactPromotions).toHaveBeenCalledWith("/book", { dryRun: false })
    expect(applyRes.actions.some((a) => a.action === "compact_promotions" && a.applied)).toBe(true)
  })

  it("Issue #191.4: auditLedgerHygiene catches unverified death hallucinations by default and never emits auto-repair for negative balances", async () => {
    const deps = makeDeps({
      loadResources: vi.fn(async () => ({
        lastUpdated: "2026-12-29T00:00:00Z",
        entries: [
          {
            item: "现银",
            currentHolder: "林渊",
            acquiredChapter: 1,
            transferHistory: [],
            currentBalance: -50,
            lastAuditedChapter: 75,
          },
        ],
      })),
      listCommittedSnapshots: vi.fn(async () => [75]),
      loadCommittedSnapshot: vi.fn(async () => ({
        chapterId: "chapter-75",
        chapterNumber: 75,
        summary: "林渊与裴玄度在寒潭汇合。",
        characters: ["林渊", "裴玄度"],
        locations: ["北境寒潭"],
        organizations: [],
        items: [],
        events: ["林渊在寒潭救下百姓", "无名刺客战死"],
        characterStateChanges: ["林渊：死亡"],
        relationshipChanges: [],
        knowledgeChanges: [],
        foreshadowingChanges: [],
        newCanonFacts: [],
        timelineEvents: [],
        conflicts: [],
        endingHook: "",
        graphNodes: [],
        graphEdges: [],
        characterDetails: { 林渊: { identity: "主角", faction: "散修", goals: "破局", arcChange: "坚守" } },
        locationDetails: {},
        organizationDetails: {},
        itemDetails: {},
        eventDetails: {},
      })),
    })

    const report = await auditLedgerHygiene("/book", { deps })
    // 1) 负结余标记 P0 且 repairable=false，且绝不产出 normalize_resource_entry 自动修复提案
    const negFinding = report.findings.find((f) => f.code === "RESOURCE_NEGATIVE_BALANCE")
    expect(negFinding).toBeDefined()
    expect(negFinding?.repairable).toBe(false)
    expect(report.proposals.some((p) => p.action === "normalize_resource_entry")).toBe(false)

    // 2) 例行巡检默认开启未佐证死亡拦截（allowUnverifiedDeaths=false）
    expect(
      report.findings.some((f) => f.code === "SNAPSHOT_LIVING_CHARACTER_DEATH_WORD_CONTAMINATION" && f.severity === "P0"),
    ).toBe(true)

    // 3) 显式允许未佐证死亡时仅跳过该项，但保留负结余告警
    const relaxedReport = await auditLedgerHygiene("/book", { deps, allowUnverifiedDeaths: true })
    expect(
      relaxedReport.findings.some((f) => f.code === "SNAPSHOT_LIVING_CHARACTER_DEATH_WORD_CONTAMINATION"),
    ).toBe(false)
    expect(relaxedReport.findings.some((f) => f.code === "RESOURCE_NEGATIVE_BALANCE")).toBe(true)
  })
})
