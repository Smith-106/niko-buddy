// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * Issue #217-4 回归测试（W5e1）：
 * 1. `chapter-ingest-legacy-backfill.ts`：跳过历史过期事实、promotions.json 加锁剥 BOM 且先校验后写 facts.json；
 * 2. `ledger-hygiene.ts`：复用 store 项目锁、缺 resolvedChapter 的已结案伏笔告警不伪造、默认全量快照扫描、同章号重复文件报冲突；
 * 3. `projection-retry.ts` + `graph-adapter.ts`：仅真实重放的章节标 healed、历史旧章补传 `historicalReplay: true` 且不倒流覆写实体页版本；
 * 4. `l9-diagnose-tool.ts` + `deep-chapter-l9-lifter-helpers.ts`：非 draft 禁止回滚、待语义复审不误回滚（机械退化/专名丢失/force 仍回滚）。
 */

import { beforeEach, describe, expect, it, vi } from "vitest"

const mockReadFile = vi.hoisted(() => vi.fn<(path: string) => Promise<string>>())
const mockExists = vi.hoisted(() => vi.fn<(path: string) => Promise<boolean>>())
const mockWriteFileAtomic = vi.hoisted(() => vi.fn<(path: string, content: string) => Promise<void>>())
const mockCreateDirectory = vi.hoisted(() => vi.fn<(path: string) => Promise<void>>())

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: mockReadFile,
    exists: mockExists,
    fileExists: mockExists,
    createDirectory: mockCreateDirectory,
    writeFile: vi.fn(async () => {}),
    writeFileAtomic: mockWriteFileAtomic,
    mkdir: vi.fn(async () => {}),
    readDir: vi.fn(async () => []),
  }
})

import type { FactsFileShape } from "@/lib/novel/canon/facts-store"
import {
  runBackfillLegacyFactsAndPromotions,
  runSanitizeAndSupersedeLegacyFacts,
  type LegacyFactSanitizeHelpers,
} from "@/lib/novel/chapter/chapter-ingest-legacy-backfill"
import type { ChapterSnapshot } from "@/lib/novel/chapter/chapter-ingest"
import {
  computeSixDimL9Snapshot,
  evaluateL9CandidateAcceptance,
} from "@/lib/novel/chapter/deep-chapter-l9-lifter-helpers"
import { retryFailedProjections } from "@/lib/novel/chapter/projection-retry"
import type { ChapterDraft, NovelSessionStatus } from "@/lib/novel/control-plane"
import { writeSnapshotToWiki } from "@/lib/novel/graph-adapter"
import { createDefaultTrackBMultiObjectivePolicy } from "@/lib/novel/kernel"
import {
  auditLedgerHygiene,
  repairLedgerHygiene,
  type LedgerHygieneDeps,
} from "@/lib/novel/memory/ledger-hygiene"
import { sourceTaintLockKey } from "@/lib/novel/memory/source-taint-tracker"
import type { PromotionStore } from "@/lib/novel/memory/promotion-bridge"
import { withProjectLock } from "@/lib/novel/novel-locks"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
import {
  emptyLedger,
  recordProjectionStatus,
  type ProjectionStatusEntry,
  type ProjectionStatusLedger,
} from "@/lib/novel/projection-status-ledger"
import type { DimensionReviewResult, SixReviewDimensionKey } from "@/lib/novel/review/dimension-review-adapter"
import { runDraftRollbackIfRegressed, type L9ToolDeps } from "./l9-diagnose-tool"
import type { MechanicalGateAnyReport } from "./mechanical-gate"

const PROJECT = "/books/w5e1-demo"

function makeSanitizeHelpers(): LegacyFactSanitizeHelpers {
  return {
    sanitizeFactSubject: (raw) => raw.replace(/^主角/, "").trim() || raw,
    normalizeFactPredicate: (raw) => raw.trim(),
    extractEnrichedFactEntry: (rawFact) => ({
      subject: "林渊",
      predicate: "境界",
      object: rawFact,
      structured: rawFact.includes("筑基"),
    }),
    shouldSupersedeUnstructuredStateFact: () => true,
    shouldSupersedeActiveFact: (_pred, priorObj, nextObj) => priorObj !== nextObj,
  }
}

function makeSnapshot(ch: number): ChapterSnapshot {
  return {
    version: 1,
    chapterNumber: ch,
    chapterName: `第${ch}章`,
    committedAt: "2026-12-30T00:00:00Z",
    sourceHash: `hash-${ch}`,
    summary: `第${ch}章摘要内容，林渊在青云宗修炼突破，击败强敌并获传承。`,
    characters: ["林渊"],
    locations: ["青云宗"],
    organizations: [],
    items: [],
    events: [`第${ch}章突破`],
    graphEdges: [],
    characterStates: [],
    facts: [],
    resources: [],
    foreshadowing: [],
    entityLinks: [],
    relations: [],
  } as unknown as ChapterSnapshot
}

function makePassGate(overrides?: Partial<MechanicalGateAnyReport>): MechanicalGateAnyReport {
  return {
    detailLevel: "compact",
    verdict: "pass",
    summary: {
      p0ErrorCount: 0,
      p1ErrorCount: 0,
      warningCount: 0,
      totalChars: 2000,
    },
    metrics: {
      slop: {
        penalty: 0,
        hits: [],
      },
    },
    issues: [],
    ...overrides,
  } as MechanicalGateAnyReport
}

function makeSixDimScores(score: number): Record<SixReviewDimensionKey, number> {
  return {
    consistency: score,
    continuity: score,
    character: score,
    thrill: score,
    pacing: score,
    pull: score,
  }
}

function makeDimResults(score: number): Partial<Record<SixReviewDimensionKey, DimensionReviewResult>> {
  const keys: SixReviewDimensionKey[] = [
    "consistency",
    "continuity",
    "character",
    "thrill",
    "pacing",
    "pull",
  ]
  const out: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>> = {}
  for (const key of keys) {
    out[key] = {
      dimensionKey: key,
      score,
      status: score >= 9 ? "pass" : "medium",
      summary: "",
      thinking: "",
      issues: [],
    }
  }
  return out
}

function makeHygieneDeps(overrides: Partial<LedgerHygieneDeps> = {}): LedgerHygieneDeps {
  return {
    listChapters: vi.fn(async () => [
      { name: "第1章.md", path: `${PROJECT}/QM/chapters/第1章.md` },
    ]),
    loadSourceTaint: vi.fn(async () => ({ version: 1 as const, entries: {} })),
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
    loadResources: vi.fn(async () => ({ entries: [], lastUpdated: "" })),
    saveResources: vi.fn(async () => {}),
    loadForeshadowing: vi.fn(async () => ({ items: [], lastUpdated: "" })),
    saveForeshadowing: vi.fn(async () => {}),
    loadOutline: vi.fn(async () => ({
      model: {
        schemaVersion: 2,
        updatedAt: "2026-12-30T00:00:00Z",
        volumes: [
          {
            number: 1,
            title: "第一卷",
            arc: "起势",
            chapters: [1, 2, 3, 4, 5].map((ch) => ({
              id: `v01c00${ch}`,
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
        ],
      },
      path: `${PROJECT}/.novel/outline-model.json`,
      migratedFrom: null,
    })),
    loadCharacters: vi.fn(async () => ({ characters: [], lastUpdated: "" })),
    listEntities: vi.fn(async () => []),
    readRawFile: vi.fn(async () => {
      const err = new Error("ENOENT") as NodeJS.ErrnoException
      err.code = "ENOENT"
      throw err
    }),
    listCommittedSnapshots: vi.fn(async () => []),
    loadCommittedSnapshot: vi.fn(async () => null),
    ...overrides,
  }
}

describe("Issue #217-4: chapter-ingest-legacy-backfill", () => {
  beforeEach(() => {
    mockReadFile.mockReset()
    mockExists.mockReset()
    mockWriteFileAtomic.mockReset()
    mockCreateDirectory.mockReset()
    mockExists.mockResolvedValue(true)
    mockWriteFileAtomic.mockResolvedValue(undefined)
    mockCreateDirectory.mockResolvedValue(undefined)
  })

  it("skips historical facts with expired_at or invalid_at during sanitize & supersede", () => {
    const factsState: FactsFileShape = {
      schema_version: "facts/1.0",
      facts: [
        {
          id: "f-expired",
          subject: "主角林渊",
          predicate: "状态",
          object: "筑基初期",
          valid_at: 1,
          expired_at: 2,
          reference_time: 1,
          episodes: [1],
          source: "test",
        },
        {
          id: "f-invalid",
          subject: "主角林渊",
          predicate: "境界",
          object: "炼气九层",
          valid_at: 2,
          invalid_at: 3,
          reference_time: 2,
          episodes: [2],
          source: "test",
        },
        {
          id: "f-active-1",
          subject: "主角林渊",
          predicate: "境界",
          object: "筑基初期",
          valid_at: 3,
          reference_time: 3,
          episodes: [3],
          source: "test",
        },
        {
          id: "f-active-2",
          subject: "林渊",
          predicate: "境界",
          object: "筑基中期",
          valid_at: 4,
          reference_time: 4,
          episodes: [4],
          source: "test",
        },
      ],
      episodes: [],
      next_id: 5,
    }

    const res = runSanitizeAndSupersedeLegacyFacts(factsState, makeSanitizeHelpers())
    expect(res.changed).toBe(true)
    const expired = res.next.facts.find((f) => f.id === "f-expired")!
    const invalid = res.next.facts.find((f) => f.id === "f-invalid")!
    const active1 = res.next.facts.find((f) => f.id === "f-active-1")!
    const active2 = res.next.facts.find((f) => f.id === "f-active-2")!

    // 已带 expired_at / invalid_at 的历史事实原样保留，不清洗、不参与 supersede
    expect(expired.subject).toBe("主角林渊")
    expect(expired.predicate).toBe("状态")
    expect(expired.invalid_at).toBeUndefined()
    expect(invalid.subject).toBe("主角林渊")
    expect(invalid.supersededBy).toBeUndefined()

    // 活跃事实正常清洗并建立 supersede 链
    expect(active1.subject).toBe("林渊")
    expect(active1.invalid_at).toBe(4)
    expect(active1.supersededBy).toBe("f-active-2")
    expect(active2.supersedes).toEqual(["f-active-1"])
  })

  it("aborts before writing facts.json when promotions.json is corrupt (no half-migration)", async () => {
    const factsJson = JSON.stringify({
      schema_version: "facts/1.0",
      facts: [
        {
          id: "f-1",
          subject: "主角林渊",
          predicate: "境界",
          object: "筑基",
          valid_at: 1,
          source_chapter: 1,
        },
      ],
      episodes: [],
      next_id: 2,
    })
    mockReadFile.mockImplementation(async (filePath: string) => {
      if (filePath.endsWith("promotions.json")) return "{corrupt-json"
      if (filePath.endsWith("facts.json")) return factsJson
      throw new Error(`unexpected read: ${filePath}`)
    })

    const writeFactsFile = vi.fn(async () => {})
    const writePromotionsStore = vi.fn(async () => {})

    await expect(
      runBackfillLegacyFactsAndPromotions(
        PROJECT,
        {
          sanitizeFacts: (state) => runSanitizeAndSupersedeLegacyFacts(state, makeSanitizeHelpers()),
          writeFactsFile,
        },
        { writePromotionsStore },
      ),
    ).rejects.toThrow()

    expect(writeFactsFile).not.toHaveBeenCalled()
    expect(writePromotionsStore).not.toHaveBeenCalled()
  })

  it("strips UTF-8 BOM from promotions.json under promotions project lock and persists both stores", async () => {
    const events: string[] = []
    const promoStore: PromotionStore = {
      records: {
        "ch-1": {
          channel: "formal-writeback",
          sourceRef: { chapterId: "ch-1", chapterNumber: 1, revision: 1 },
          targetRef: { episodeId: "ep-1" },
          acceptTimestamp: "2026-12-30T00:00:00Z",
          replayKey: "formal-writeback:ch-1:all:1",
          gatePass: {
            decisionGates: true,
            consistencyP0: true,
            manualFinal: true,
            evaluatedAt: "2026-12-30T00:00:00Z",
          },
          finalSnapshot: {
            chapterId: "ch-1",
            contentDigestPrefix: "h1",
            extractedAt: "2026-12-30T00:00:00Z",
          },
          trustSource: { adrTrust: "full", license: "MIT" },
          status: "promoted",
          recordedAt: "2026-12-30T00:00:00Z",
        },
      },
    }
    const factsJson = JSON.stringify({
      schema_version: "facts/1.0",
      facts: [
        {
          id: "f-1",
          subject: "主角林渊",
          predicate: "境界",
          object: "筑基",
          valid_at: 1,
          source_chapter: 1,
        },
      ],
      episodes: [],
      next_id: 2,
    })
    mockReadFile.mockImplementation(async (filePath: string) => {
      if (filePath.endsWith("promotions.json")) {
        events.push("read:promotions")
        return `\uFEFF${JSON.stringify(promoStore)}`
      }
      if (filePath.endsWith("facts.json")) {
        events.push("read:facts")
        return `\uFEFF${factsJson}`
      }
      throw new Error(`unexpected read: ${filePath}`)
    })

    const writeFactsFile = vi.fn(async () => {
      events.push("write:facts")
    })
    const writePromotionsStore = vi.fn(async () => {
      events.push("write:promotions")
    })

    // 先抢占 promotions 锁并等待真正进入临界区，验证 Phase 1 确实受 promotions:${PROJECT} 互斥保护
    let markAcquired!: () => void
    const lockAcquired = new Promise<void>((resolve) => {
      markAcquired = resolve
    })
    let releaseLock!: () => void
    const lockHeld = new Promise<void>((resolve) => {
      releaseLock = resolve
    })
    const lockHolder = withProjectLock(`promotions:${PROJECT}`, async () => {
      events.push("lock:acquired")
      markAcquired()
      await lockHeld
      events.push("lock:released")
    })

    await lockAcquired
    const backfillPromise = runBackfillLegacyFactsAndPromotions(
      PROJECT,
      {
        sanitizeFacts: (state) => runSanitizeAndSupersedeLegacyFacts(state, makeSanitizeHelpers()),
        writeFactsFile,
      },
      { writePromotionsStore },
    )

    // 让出多拍事件循环，确认未释放锁前不会读取 promotions.json
    await new Promise((resolve) => setTimeout(resolve, 15))
    expect(events).toEqual(["lock:acquired"])

    releaseLock()
    await lockHolder
    const res = await backfillPromise

    expect(res.factsUpdated).toBe(true)
    expect(res.promotionsBackfilledCount).toBe(1)
    expect(res.promotionsPersisted).toBe(true)
    expect(events).toEqual([
      "lock:acquired",
      "lock:released",
      "read:promotions",
      "read:facts",
      "write:facts",
      "write:promotions",
    ])
  })
})

describe("Issue #217-4: ledger-hygiene", () => {
  it("reports missing resolvedChapter as non-repairable gap & warning instead of fabricating max chapter", async () => {
    const saveForeshadowing = vi.fn(async () => {})
    const deps = makeHygieneDeps({
      loadForeshadowing: vi.fn(async () => ({
        items: [
          {
            id: "fs-gap",
            name: "",
            description: "古玉秘密",
            status: "resolved" as const,
            plantedChapter: 3,
            advancedChapters: [6],
            relatedCharacters: [],
            relatedEvents: [],
            notes: "",
          },
        ],
        lastUpdated: "",
      })),
      saveForeshadowing,
    })

    const audit = await auditLedgerHygiene(PROJECT, { deps })
    const finding = audit.findings.find((f) => f.code === "FORESHADOWING_RESOLVED_MISSING_CHAPTER")
    expect(finding).toBeDefined()
    expect(finding?.repairable).toBe(false)
    expect(finding?.suggestedAction).toBeUndefined()

    const repair = await repairLedgerHygiene(PROJECT, { dryRun: false, deps })
    expect(repair.actions.filter((a) => a.domain === "foreshadowing")).toHaveLength(0)
    expect(saveForeshadowing).not.toHaveBeenCalled()
    expect(repair.warnings.some((w) => w.includes("fs-gap") && w.includes("resolvedChapter"))).toBe(true)
  })

  it("scans all committed snapshots by default and respects explicit checkLatestSnapshotsCount", async () => {
    const deps = makeHygieneDeps({
      listCommittedSnapshots: vi.fn(async () => [1, 2, 3, 4, 5]),
      loadCommittedSnapshot: vi.fn(async (_pp, ch) => {
        if (ch === 1) {
          // 早期第 1 章存在空心摘要且无实体信号的脏快照
          return {
            ...makeSnapshot(1),
            summary: "",
            characters: [],
            locations: [],
            events: [],
          } as unknown as ChapterSnapshot
        }
        return makeSnapshot(ch)
      }),
    })

    // 默认全量扫描：必须扫到第 1 章（不再只查最新 3 章留下盲区）
    const fullAudit = await auditLedgerHygiene(PROJECT, { deps })
    expect(fullAudit.findings.some((f) => f.domain === "snapshot" && f.chapterNumber === 1)).toBe(true)

    // 显式指定只查最新 2 章：仅扫第 4、5 章，跳过第 1 章
    const scopedAudit = await auditLedgerHygiene(PROJECT, { checkLatestSnapshotsCount: 2, deps })
    expect(scopedAudit.findings.some((f) => f.domain === "snapshot")).toBe(false)
  })

  it("reports duplicate chapter number files as P0 conflict and never silently overwrites or prunes them", async () => {
    const rebindSourceTaint = vi.fn(async () => true)
    const pruneDeletedSourceTaint = vi.fn(async () => true)
    const deps = makeHygieneDeps({
      listChapters: vi.fn(async () => [
        { name: "第5章-旧版.md", path: `${PROJECT}/QM/chapters/第5章-旧版.md` },
        { name: "第5章-新版.md", path: `${PROJECT}/QM/chapters/第5章-新版.md` },
      ]),
      loadSourceTaint: vi.fn(async () => ({
        version: 1 as const,
        entries: {
          "5": {
            chapterNumber: 5,
            path: `${PROJECT}/QM/chapters/第5章-草稿改名.md`,
            dirtySources: [],
            sourceRefs: [],
            sourceReceiptHash: "hash-5",
            needs_review: false,
            taintReasons: [],
            updatedAt: "2026-12-30T00:00:00Z",
          },
        },
      })),
      rebindSourceTaint,
      pruneDeletedSourceTaint,
    })

    const audit = await auditLedgerHygiene(PROJECT, { deps })
    const conflict = audit.findings.find((f) => f.code === "DUPLICATE_CHAPTER_NUMBER_FILES")
    expect(conflict).toBeDefined()
    expect(conflict?.severity).toBe("P0")

    const repair = await repairLedgerHygiene(PROJECT, { dryRun: false, deps })
    expect(rebindSourceTaint).not.toHaveBeenCalled()
    expect(pruneDeletedSourceTaint).not.toHaveBeenCalled()
    expect(repair.warnings.some((w) => w.includes("第 5 章") && w.includes("重复正式章节文件"))).toBe(true)
  })

  it("serializes repairLedgerHygiene against store-shared projection-store and source-taint locks", async () => {
    const events: string[] = []
    let markChaptersListed!: () => void
    const chaptersListed = new Promise<void>((resolve) => {
      markChaptersListed = resolve
    })
    const deps = makeHygieneDeps({
      listChapters: vi.fn(async () => {
        events.push("hygiene:listChapters")
        markChaptersListed()
        return [{ name: "第1章.md", path: `${PROJECT}/QM/chapters/第1章.md` }]
      }),
      loadSourceTaint: vi.fn(async () => {
        events.push("hygiene:loadSourceTaint")
        return { version: 1 as const, entries: {} }
      }),
      loadResources: vi.fn(async () => {
        events.push("hygiene:loadResources")
        return { entries: [], lastUpdated: "" }
      }),
    })

    let markProjAcquired!: () => void
    const projAcquired = new Promise<void>((resolve) => {
      markProjAcquired = resolve
    })
    let releaseProjLock!: () => void
    const projLockGate = new Promise<void>((resolve) => {
      releaseProjLock = resolve
    })
    const projHolder = withProjectLock(`projection-store:${PROJECT}`, async () => {
      events.push("proj-lock:held")
      markProjAcquired()
      await projLockGate
      events.push("proj-lock:released")
    })

    let markTaintAcquired!: () => void
    const taintAcquired = new Promise<void>((resolve) => {
      markTaintAcquired = resolve
    })
    let releaseTaintLock!: () => void
    const taintLockGate = new Promise<void>((resolve) => {
      releaseTaintLock = resolve
    })
    const taintHolder = withProjectLock(sourceTaintLockKey(PROJECT), async () => {
      events.push("taint-lock:held")
      markTaintAcquired()
      await taintLockGate
      events.push("taint-lock:released")
    })

    await Promise.all([projAcquired, taintAcquired])
    const repairPromise = repairLedgerHygiene(PROJECT, { dryRun: false, deps })

    await new Promise((resolve) => setTimeout(resolve, 15))
    // 持有外层 projection-store 锁期间，repair 不能进入临界区
    expect(events.includes("hygiene:listChapters")).toBe(false)
    expect(events.includes("hygiene:loadSourceTaint")).toBe(false)

    releaseProjLock()
    await projHolder
    await chaptersListed
    await new Promise((resolve) => setTimeout(resolve, 15))
    // projection-store 释放后进入 listChapters，但持有 source-taint 锁期间不能进入 loadSourceTaint
    expect(events.includes("hygiene:listChapters")).toBe(true)
    expect(events.includes("hygiene:loadSourceTaint")).toBe(false)
    expect(events.includes("hygiene:loadResources")).toBe(false)

    releaseTaintLock()
    await taintHolder
    await repairPromise

    expect(events.indexOf("proj-lock:released")).toBeLessThan(events.indexOf("hygiene:listChapters"))
    expect(events.indexOf("taint-lock:released")).toBeLessThan(events.indexOf("hygiene:loadSourceTaint"))
    expect(events.indexOf("hygiene:loadSourceTaint")).toBeLessThan(events.indexOf("hygiene:loadResources"))
  })
})

describe("Issue #217-4: projection-retry & historicalReplay", () => {
  beforeEach(() => {
    mockReadFile.mockReset()
    mockExists.mockReset()
    mockWriteFileAtomic.mockReset()
    mockCreateDirectory.mockReset()
    mockWriteFileAtomic.mockResolvedValue(undefined)
    mockCreateDirectory.mockResolvedValue(undefined)
  })

  it("only marks actually replayed chapters healed and passes historicalReplay: true for older chapters", async () => {
    let currentLedger: ProjectionStatusLedger = emptyLedger()
    currentLedger = recordProjectionStatus(currentLedger, 10, "character", "failed", "corrupt ch10")
    currentLedger = recordProjectionStatus(currentLedger, 12, "character", "failed", "temp ch12")
    currentLedger = recordProjectionStatus(currentLedger, 10, "graph_entity_pages", "failed", "wiki err")
    currentLedger = recordProjectionStatus(
      currentLedger,
      10,
      "summary_structured_memory",
      "failed",
      "summary err",
    )

    const mergeLedgerDelta = vi.fn(
      async (
        _pp: string,
        delta: Pick<ProjectionStatusLedger, "chapters" | "auditTrail">,
      ): Promise<Set<ProjectionStatusEntry>> => {
        const applied = new Set<ProjectionStatusEntry>()
        const next: ProjectionStatusLedger = {
          ...currentLedger,
          chapters: { ...currentLedger.chapters },
          auditTrail: [...(currentLedger.auditTrail ?? []), ...(delta.auditTrail ?? [])],
        }
        for (const [ch, cells] of Object.entries(delta.chapters ?? {})) {
          next.chapters[ch] = { ...(next.chapters[ch] ?? {}), ...cells }
          for (const entry of Object.values(cells)) applied.add(entry)
        }
        currentLedger = next
        return applied
      },
    )

    const writeWiki = vi.fn(async () => [] as string[])
    const exportMemoryWiki = vi.fn(async () => [] as string[])

    const res = await retryFailedProjections(
      PROJECT,
      { now: "2026-12-30T12:00:00Z" },
      {
        loadLedger: async () => currentLedger,
        mergeLedgerDelta,
        // 仅成功重放第 12 章，第 10 章损坏被跳过
        rebuildRegistry: vi.fn(async () => ({
          rebuilt: ["character"],
          snapshots: [makeSnapshot(12)],
        })),
        listCommittedSnapshots: vi.fn(async () => [10, 12]),
        loadChapterSnapshot: vi.fn(async (_pp, ch) => makeSnapshot(ch)),
        writeWiki,
        exportMemoryWiki,
      },
    )

    // 第 12 章 character 标 healed，第 10 章 character 进 skipped 且账本维持 failed
    expect(res.healed.map((i) => `${i.chapterNumber}:${i.projection}`).sort()).toEqual([
      "10:graph_entity_pages",
      "10:summary_structured_memory",
      "12:character",
    ])
    expect(res.skipped.some((i) => i.chapterNumber === 10 && i.projection === "character")).toBe(true)
    expect(currentLedger.chapters["10"]?.character?.status).toBe("failed")
    expect(currentLedger.chapters["12"]?.character?.status).toBe("committed")

    // 历史旧章（第 10 章 < 已提交最大章第 12 章）必须传递 historicalReplay: true
    expect(writeWiki).toHaveBeenCalledWith(
      PROJECT,
      expect.objectContaining({ chapterNumber: 10 }),
      expect.any(Function),
      { historicalReplay: true },
    )
    expect(exportMemoryWiki).toHaveBeenCalledWith(
      PROJECT,
      expect.objectContaining({ chapterNumber: 10 }),
      { historicalReplay: true },
    )
  })

  it("writeSnapshotToWiki with historicalReplay: true preserves newer source_sequence on existing entity pages", async () => {
    const existingEntityContent = [
      "---",
      "type: entity",
      'title: "林渊"',
      "created: 2026-12-01",
      "updated: 2026-12-15",
      "tags: [character]",
      "aliases: []",
      "related: []",
      'snapshot_id: "ch-015"',
      'source_type: "chapter_snapshot"',
      "source_sequence: 15",
      'source_revision: "rev-15"',
      "is_historical: false",
      'sources: ["第15章.md"]',
      "---",
      "",
      "# 林渊",
      "",
      "- 最新境界：金丹期",
      "",
    ].join("\n")

    mockExists.mockImplementation(async (p: string) => p.includes("林渊"))
    mockReadFile.mockImplementation(async (p: string) => {
      if (p.includes("林渊")) return existingEntityContent
      throw new Error(`ENOENT: ${p}`)
    })

    const written: Array<{ path: string; content: string }> = []
    mockWriteFileAtomic.mockImplementation(async (p: string, content: string) => {
      written.push({ path: p, content })
    })

    const histSnapshot = {
      ...makeSnapshot(10),
      characterStates: [
        {
          characterName: "林渊",
          state: "筑基初期",
          location: "青云宗",
        },
      ],
    } as unknown as ChapterSnapshot

    const paths = await writeSnapshotToWiki(PROJECT, histSnapshot, undefined, {
      historicalReplay: true,
    })

    expect(paths.length).toBeGreaterThanOrEqual(1)
    const linWrite = written.find((w) => w.path.includes("林渊"))
    expect(linWrite).toBeDefined()
    // 历史旧章重放不得将 source_sequence: 15 / snapshot_id: "ch-015" 倒流覆写为第 10 章
    expect(linWrite!.content).toContain("source_sequence: 15")
    expect(linWrite!.content).toContain('snapshot_id: "ch-015"')
    expect(linWrite!.content).toContain("第15章.md")
    expect(linWrite!.content).toContain("010.snapshot.json")
  })
})

describe("Issue #217-4: draft.rollback_if_regressed & L9 acceptance", () => {
  const baselineText = "林渊提着青霜剑踏入雨夜，雨滴顺着屋檐落下，映出冷冽剑光。"
  const candidateText = "林渊手握青霜剑步入雨夜，雨丝顺着飞檐滑落，剑刃泛起微寒。"

  function makeRollbackDeps(
    drafts: ChapterDraft[],
    overrides?: Partial<L9ToolDeps>,
  ): { deps: L9ToolDeps; writeRollbackDraft: ReturnType<typeof vi.fn> } {
    const writeRollbackDraft = vi.fn(async () => ({ id: "draft_restored" }))
    const deps: L9ToolDeps = {
      listDrafts: vi.fn(async () => drafts),
      readDraft: vi.fn(async (_pp, id) => drafts.find((d) => d.id === id) ?? null),
      listChapters: vi.fn(async () => []),
      readFileText: vi.fn(async () => ""),
      loadCharacterNames: vi.fn(async () => ["林渊", "青霜剑"]),
      runMechanicalGate: vi.fn(async () => makePassGate()),
      writeRollbackDraft,
      ...overrides,
    }
    return { deps, writeRollbackDraft }
  }

  it("rejects non-draft candidate with DRAFT_NOT_MUTABLE", async () => {
    const baseline: ChapterDraft = {
      id: "draft_base",
      chapterName: "第10章",
      content: baselineText,
      status: "saved",
      createdAt: 1000,
    }
    const candidate: ChapterDraft = {
      id: "draft_saved",
      chapterName: "第10章",
      content: candidateText,
      status: "saved",
      parentDraftId: "draft_base",
      createdAt: 2000,
    }
    const { deps, writeRollbackDraft } = makeRollbackDeps([baseline, candidate])
    const sha = await computeCheckpointDigest(candidate.content)

    await expect(
      runDraftRollbackIfRegressed(
        PROJECT,
        { draftId: candidate.id, expectedSha256: sha },
        deps,
      ),
    ).rejects.toThrow(/DRAFT_NOT_MUTABLE/)
    expect(writeRollbackDraft).not.toHaveBeenCalled()
  })

  it("does not falsely roll back an unreviewed patched draft when baseline has 6D scores and mechanical/proper-noun checks pass", async () => {
    const baseline: ChapterDraft = {
      id: "draft_base",
      chapterName: "第10章",
      content: baselineText,
      status: "draft",
      createdAt: 1000,
    }
    const candidate: ChapterDraft = {
      id: "draft_patch",
      chapterName: "第10章",
      content: candidateText,
      status: "draft",
      parentDraftId: "draft_base",
      createdAt: 2000,
    }
    const status = {
      external_draft_states: {
        draft_base: {
          dimension_results: {
            consistency: { score: 9.2 },
            continuity: { score: 9.2 },
            character: { score: 9.2 },
            thrill: { score: 9.2 },
            pacing: { score: 9.2 },
            pull: { score: 9.2 },
          },
        },
      },
    } as unknown as NovelSessionStatus
    const { deps, writeRollbackDraft } = makeRollbackDeps([baseline, candidate], {
      loadStatus: vi.fn(async () => status),
    })
    const sha = await computeCheckpointDigest(candidate.content)

    const res = await runDraftRollbackIfRegressed(
      PROJECT,
      { draftId: candidate.id, expectedSha256: sha },
      deps,
    )
    expect(res.rolledBack).toBe(false)
    expect(res.regressed).toBe(false)
    expect(res.pendingSemanticReview).toBe(true)
    expect(writeRollbackDraft).not.toHaveBeenCalled()

    // 同场景显式 force=true 仍应执行回滚
    const forced = await runDraftRollbackIfRegressed(
      PROJECT,
      { draftId: candidate.id, expectedSha256: sha, force: true },
      deps,
    )
    expect(forced.rolledBack).toBe(true)
    expect(forced.forced).toBe(true)
    expect(writeRollbackDraft).toHaveBeenCalledTimes(1)
  })

  it("still rolls back unreviewed patched draft when proper noun or mechanical gate regresses", async () => {
    const baseline: ChapterDraft = {
      id: "draft_base",
      chapterName: "第10章",
      content: baselineText,
      status: "draft",
      createdAt: 1000,
    }
    const candidate: ChapterDraft = {
      id: "draft_bad_patch",
      chapterName: "第10章",
      content: "他手握无名长剑步入雨夜，雨丝顺着飞檐滑落。",
      status: "draft",
      parentDraftId: "draft_base",
      createdAt: 2000,
    }
    const { deps, writeRollbackDraft } = makeRollbackDeps([baseline, candidate], {
      runMechanicalGate: vi.fn(async ({ text }) =>
        text === candidate.content
          ? makePassGate({
              verdict: "fail",
              summary: {
                verdict: "fail",
                blockingGate: "consistency",
                p0ErrorCount: 1,
                p0WarningCount: 0,
                p1ErrorCount: 0,
                p1WarningCount: 0,
                p2Status: "pending",
                nextAction: "fix_p0",
              },
            })
          : makePassGate(),
      ),
    })
    const sha = await computeCheckpointDigest(candidate.content)

    const res = await runDraftRollbackIfRegressed(
      PROJECT,
      {
        draftId: candidate.id,
        expectedSha256: sha,
        beforeScores: makeSixDimScores(9.1),
      },
      deps,
    )
    expect(res.rolledBack).toBe(true)
    expect(res.regressed).toBe(true)
    expect(writeRollbackDraft).toHaveBeenCalledTimes(1)
  })

  it("keeps default evaluateL9CandidateAcceptance fail-closed when allowPendingSemanticReview is omitted", () => {
    const beforeSnapshot = computeSixDimL9Snapshot(makeDimResults(9.1), 9.0)
    const afterSnapshot = computeSixDimL9Snapshot(undefined, 9.0)
    const decision = evaluateL9CandidateAcceptance({
      beforeText: baselineText,
      afterText: candidateText,
      beforeSnapshot,
      afterSnapshot,
      beforeSlop: 0,
      afterSlop: 0,
      policy: createDefaultTrackBMultiObjectivePolicy(),
      knownProperNouns: ["林渊", "青霜剑"],
      blockingCount: 0,
      reviewParseFailed: false,
      prePolishSemanticallyReviewed: true,
      postPolishSemanticCompleted: false,
      requireMonotonicGain: true,
    })
    expect(decision.accept).toBe(false)
  })
})
