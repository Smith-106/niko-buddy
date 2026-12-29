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

  it("blocks living character status contaminated with death keywords while allowing corroborated deaths", () => {
    const nearDeath = validateChapterSnapshotSanity(
      {
        chapterNumber: 75,
        summary: "林渊险死还生。",
        characterStateChanges: ["林渊：濒死挣扎，靠副符吊命存活"],
      },
      { knownLivingCharacters: ["林渊"] },
    )
    expect(nearDeath.ok).toBe(false)
    expect(
      nearDeath.blockingIssues.some((i) => i.code === "LIVING_CHARACTER_DEATH_WORD_CONTAMINATION"),
    ).toBe(true)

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
  })
})
