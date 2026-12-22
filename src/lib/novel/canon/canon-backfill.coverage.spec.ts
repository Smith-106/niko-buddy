// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import { invoke } from "@tauri-apps/api/core"
import { listDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { useWikiStore } from "@/stores/wiki-store"
import { computeCheckpointDigestOf } from "../pipeline/checkpoint-digest"
import type { CanonDualWriteDeps, CanonDualWriteOp, CanonWriteOutcome } from "./canon-dual-write"
import * as CanonGraphClient from "./canon-graph-client"
import type { RawCanonEdge } from "./canon-graph-client"
import type { NovelSessionStatus } from "../novel-session-status"
import * as PromotionBridge from "../memory/promotion-bridge"
import {
  activateCanonDualMigration,
  backfillCanonHistory,
  buildBackfillOps,
  defaultCanonBackfillDeps,
  detectSupersedeDivergences,
  runCanonHistoryBackfill,
  type CanonBackfillDeps,
} from "./canon-backfill"
import { normalizeChapterSnapshot } from "../chapter/chapter-snapshot-normalize"

const opsOverride = vi.hoisted(() => ({
  episodeOps: null as CanonDualWriteOp[] | null,
  emptyDrafts: false,
}))

vi.mock("./canon-backfill-ops", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./canon-backfill-ops")>()
  return {
    ...actual,
    buildEpisodeBackfillOps: async (
      ...args: Parameters<typeof actual.buildEpisodeBackfillOps>
    ) => {
      if (opsOverride.episodeOps !== null) {
        return opsOverride.episodeOps
      }
      return actual.buildEpisodeBackfillOps(...args)
    },
    buildWorldFactDrafts: async (
      ...args: Parameters<typeof actual.buildWorldFactDrafts>
    ) => {
      if (opsOverride.emptyDrafts) return []
      return actual.buildWorldFactDrafts(...args)
    },
    buildModalityDrafts: async (
      ...args: Parameters<typeof actual.buildModalityDrafts>
    ) => {
      if (opsOverride.emptyDrafts) return []
      return actual.buildModalityDrafts(...args)
    },
  }
})

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }))
vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  const writeFileAtomicFn = vi.fn(async (_path: string, _content: string) => {})
  return {
    ...actual,
    createDirectory: vi.fn(async () => {}),
    readFile: vi.fn(async () => ""),
    writeFileAtomic: writeFileAtomicFn,
    writeFilesAtomic: vi.fn(async (files: Array<[string, string]>) => {
      for (const [p, c] of files) await writeFileAtomicFn(p, c)
    }),
    listDirectory: vi.fn(async () => []),
  }
})

const PROJECT = "C:/proj/backfill-cov"
const listDirectoryMock = vi.mocked(listDirectory)
const readFileMock = vi.mocked(readFile)
const writeFileAtomicMock = vi.mocked(writeFileAtomic)
const invokeMock = vi.mocked(invoke)

function makeMockDualWrite(overrides: Partial<CanonDualWriteDeps> = {}): CanonDualWriteDeps {
  return {
    writeLegacy: async () => ({ ok: true }),
    writeCanon: async (_pp, payload) => {
      if (payload.kind === "episode") return { ok: true }
      return { ok: true }
    },
    queueRead: async () => "",
    queueWrite: async () => {},
    ...overrides,
  }
}

beforeEach(() => {
  vi.restoreAllMocks()
  listDirectoryMock.mockReset().mockResolvedValue([])
  readFileMock.mockReset().mockResolvedValue("")
  invokeMock.mockReset().mockResolvedValue(undefined)
})

describe("canon-backfill coverage", () => {
  it("defaultCanonBackfillDeps 覆盖目录成功/异常回退与 readSnapshotText", async () => {
    listDirectoryMock.mockResolvedValueOnce([{ name: "001.snapshot.json", path: `${PROJECT}/.novel/snapshots/001.snapshot.json`, is_dir: false }])
    readFileMock.mockResolvedValueOnce('{"chapterNumber":1}')
    const deps = defaultCanonBackfillDeps()
    expect(await deps.listSnapshotsDir(`${PROJECT}/.novel/snapshots`)).toHaveLength(1)
    expect(await deps.readSnapshotText(`${PROJECT}/.novel/snapshots/001.snapshot.json`)).toBe('{"chapterNumber":1}')

    listDirectoryMock.mockRejectedValueOnce(new Error("enoent"))
    expect(await deps.listSnapshotsDir(`${PROJECT}/.novel/snapshots`)).toEqual([])
  })

  it("buildBackfillOps 覆盖 projectPath 先序查边、belief/hypothesis 模态事实与 supersededFacts 匹配", async () => {
    invokeMock.mockResolvedValueOnce({
      edges: [
        {
          id: "prior-id-match",
          source_id: "林澈",
          target_id: "长剑",
          predicate: "持有",
          edge_kind: "world_fact",
          valid_at: 1,
          invalid_at: null,
          source_chapter: 2,
          revealed_at: 2,
          known_by: [],
          modality: "assertive",
          digest: "d-prior-1",
          archived: false,
        },
        {
          id: "prior-triple-match",
          source_id: "林澈",
          target_id: "长剑",
          predicate: "持有",
          edge_kind: "world_fact",
          valid_at: 1,
          invalid_at: null,
          source_chapter: 2,
          revealed_at: 2,
          known_by: [],
          modality: "assertive",
          digest: "d-prior-2",
          archived: false,
        },
        {
          id: "prior-digest-match",
          source_id: "林澈",
          target_id: "旧匕首",
          predicate: "持有",
          edge_kind: "world_fact",
          valid_at: 1,
          invalid_at: null,
          source_chapter: 2,
          revealed_at: 2,
          known_by: [],
          modality: "assertive",
          digest: "digest-super-1",
          archived: false,
        },
      ],
    })

    const rawSnap = normalizeChapterSnapshot({
      chapterId: "chapter-2",
      chapterNumber: 2,
      newCanonFacts: ["林澈:持有:新剑"],
      beliefFacts: [{ subject: "苏璃", predicate: "怀疑", object: "长老", holder: "苏璃", provenance: "自忖", chapterNumber: 2 }],
      hypothesisFacts: [{ subject: "暗门", predicate: "通向", object: "地库", holder: "林澈", confidence: 0.7, chapterNumber: 2 }],
    })
    if (!rawSnap) throw new Error("expected snapshot")
    const snap = rawSnap
    const opsFromPath = await buildBackfillOps(snap, { projectPath: PROJECT })
    expect(opsFromPath.length).toBe(4)
    expect(invokeMock).toHaveBeenCalledWith(
      "canon_query",
      expect.objectContaining({ projectId: PROJECT }),
    )

    const sameChapterPrior: RawCanonEdge[] = [
      {
        id: "old-id-1",
        source_id: "林澈",
        target_id: "铁剑",
        predicate: "持有",
        edge_kind: "world_fact",
        valid_at: 2,
        invalid_at: null,
        source_chapter: 2,
        revealed_at: 2,
        known_by: [],
        modality: "assertive",
        digest: "d-old-1",
        archived: false,
      },
      {
        id: "old-digest-2",
        source_id: "林澈",
        target_id: "断刀",
        predicate: "持有",
        edge_kind: "world_fact",
        valid_at: 2,
        invalid_at: null,
        source_chapter: 2,
        revealed_at: 2,
        known_by: [],
        modality: "assertive",
        digest: "sup-dig-2",
        archived: false,
      },
      {
        id: "old-triple-3",
        source_id: "林澈",
        target_id: "木杖",
        predicate: "持有",
        edge_kind: "world_fact",
        valid_at: 2,
        invalid_at: null,
        source_chapter: 2,
        revealed_at: 2,
        known_by: [],
        modality: "assertive",
        digest: "d-triple-3",
        archived: false,
      },
    ]

    const opsWithSuperseded = await buildBackfillOps(snap, {
      existingEdges: sameChapterPrior,
      includeSameChapterConflict: false,
      supersededFacts: new Set(["old-id-1", "sup-dig-2", "林澈:持有:木杖"]),
    })
    const wfOp = opsWithSuperseded.find((op) => op.canonPayload.kind === "supersede")
    expect(wfOp?.canonPayload.kind).toBe("supersede")
    if (wfOp?.canonPayload.kind === "supersede") {
      expect(wfOp.canonPayload.request.old_edge_ids).toEqual(
        expect.arrayContaining(["old-id-1", "old-digest-2", "old-triple-3"]),
      )
    }
  })

  it("detectSupersedeDivergences 覆盖 query 异常、空库、旧槽位与新 digest 集合差配对", async () => {
    const rawSnap = normalizeChapterSnapshot({
      chapterId: "chapter-1",
      chapterNumber: 1,
      newCanonFacts: ["事实甲", "事实乙"],
    })
    if (!rawSnap) throw new Error("expected snapshot")
    const snap = rawSnap
    const ops = await buildBackfillOps(snap)
    const epOps = ops.filter((o) => o.canonPayload.kind === "episode")

    expect(await detectSupersedeDivergences(PROJECT, 1, [])).toEqual([])

    const queryEpSpy = vi.spyOn(CanonGraphClient, "queryEpisodesByChapter")
    queryEpSpy.mockRejectedValueOnce(new Error("db not init"))
    expect(await detectSupersedeDivergences(PROJECT, 1, ops)).toEqual([])

    queryEpSpy.mockResolvedValueOnce({ episodes: [], total: 0, max_revision: 0 })
    expect(await detectSupersedeDivergences(PROJECT, 1, ops)).toEqual([])

    queryEpSpy.mockResolvedValueOnce({
      episodes: [
        { id: "ch1-fact0", digest: "stale-slot-0" },
        { id: "ch1-ep-abcdef012345", digest: "removed-digest-1" },
        { id: "ch1-ep-1234567890ab", digest: epOps[1]?.digest ?? "" },
        { id: "other-format", digest: "ignore" },
      ],
    } as Awaited<ReturnType<typeof CanonGraphClient.queryEpisodesByChapter>>)
    const divs = await detectSupersedeDivergences(PROJECT, 1, ops)
    expect(divs).toEqual([
      { slot: 0, oldDigest: "stale-slot-0", newDigest: epOps[0]?.digest },
      { slot: 0, oldDigest: "removed-digest-1", newDigest: epOps[0]?.digest },
    ])

    // 当 addedDigests 为空但仍有 stale digest 时回退到 newEpisodeDigests[0]
    const opWithEmptyDigest: CanonDualWriteOp = { ...epOps[0]!, digest: "" }
    queryEpSpy.mockResolvedValueOnce({
      episodes: [{ id: "ch1-ep-aaaaaaaaaaaa", digest: "orphan-old" }],
    } as Awaited<ReturnType<typeof CanonGraphClient.queryEpisodesByChapter>>)
    const fallbackDiv = await detectSupersedeDivergences(PROJECT, 1, [epOps[0]!, opWithEmptyDigest])
    expect(fallbackDiv).toEqual([
      { slot: 0, oldDigest: "orphan-old", newDigest: epOps[0]?.digest },
    ])
  })

  it("backfillCanonHistory 与 runCanonHistoryBackfill 覆盖 upsertEntities、活跃边失效、promote/audit 容错与空路径校验", async () => {
    await expect(runCanonHistoryBackfill("   ")).rejects.toThrow("canon backfill requires an open project path")

    const ch1Snap = {
      chapterId: "chapter-1",
      chapterNumber: 1,
      revision: 3,
      characters: ["林澈"],
      locations: ["青石镇"],
      newCanonFacts: ["林澈|位于|青石镇"],
      beliefFacts: [],
      hypothesisFacts: [],
    }
    const oldDigest = await computeCheckpointDigestOf({
      chapter: 1,
      kind: "world_fact",
      fact: "林澈|位于|雾港",
      sourceId: "林澈",
      predicate: "位于",
      targetId: "雾港",
    })
    const ch2NoFacts = { chapterId: "chapter-2", chapterNumber: 2, newCanonFacts: [] }

    vi.spyOn(CanonGraphClient, "queryEpisodesByChapter").mockResolvedValue({
      episodes: [{ id: "ch1-ep-999999999999", digest: oldDigest }],
    } as Awaited<ReturnType<typeof CanonGraphClient.queryEpisodesByChapter>>)

    const promoteSpy = vi.spyOn(PromotionBridge, "promote").mockRejectedValueOnce(new Error("promote fail"))
    const auditSpy = vi.spyOn(PromotionBridge, "promotionAudit").mockResolvedValueOnce({
      consistent: false,
      recordWithoutEntry: ["r1"],
      entryWithoutRecord: [],
    } as unknown as Awaited<ReturnType<typeof PromotionBridge.promotionAudit>>)

    const prevEmb = useWikiStore.getState().embeddingConfig
    useWikiStore.setState({ embeddingConfig: { ...prevEmb, enabled: true } })

    const upsertEntities = vi.fn().mockRejectedValueOnce(new Error("fts warn"))
    const deps: CanonBackfillDeps = {
      listSnapshotsDir: async () => [
        { name: "001.snapshot.json", path: `${PROJECT}/.novel/snapshots/001.snapshot.json`, is_dir: false },
        { name: "002.snapshot.json", path: `${PROJECT}/.novel/snapshots/002.snapshot.json`, is_dir: false },
      ],
      readSnapshotText: async (p) => (p.includes("001") ? JSON.stringify(ch1Snap) : JSON.stringify(ch2NoFacts)),
      dualWrite: makeMockDualWrite({ upsertEntities }),
      queryExistingEdges: async () => [
        {
          id: "seed-old-edge",
          source_id: "林澈",
          target_id: "雾港",
          predicate: "位于",
          edge_kind: "world_fact",
          valid_at: 1,
          invalid_at: null,
          source_chapter: 1,
          revealed_at: 1,
          known_by: [],
          modality: "assertive",
          digest: oldDigest,
          archived: false,
        },
        {
          id: "archived-skip",
          source_id: "a",
          target_id: "b",
          predicate: "p",
          edge_kind: "world_fact",
          valid_at: 1,
          invalid_at: null,
          source_chapter: 1,
          revealed_at: 1,
          known_by: [],
          modality: "assertive",
          digest: "x",
          archived: true,
        },
      ],
    }

    const rep1 = await runCanonHistoryBackfill(PROJECT, deps, 1_700_000_000_000)
    expect(rep1.perChapter.map((p) => p.status)).toEqual(["backfilled", "no-facts"])
    expect(upsertEntities).toHaveBeenCalled()
    expect(promoteSpy).toHaveBeenCalledWith(expect.objectContaining({ revision: 3 }))
    expect(auditSpy).toHaveBeenCalled()

    // 再测 queryExistingEdges 抛错 + promotionAudit 抛错 + revision 非法回退 1
    promoteSpy.mockResolvedValue({ ok: true } as unknown as Awaited<ReturnType<typeof PromotionBridge.promote>>)
    auditSpy.mockRejectedValueOnce(new Error("audit warn"))
    const rep2 = await backfillCanonHistory(
      {
        ...deps,
        listSnapshotsDir: async () => [{ name: "001.snapshot.json", path: `${PROJECT}/.novel/snapshots/001.snapshot.json`, is_dir: false }],
        readSnapshotText: async () => JSON.stringify({ ...ch1Snap, revision: 0 }),
        queryExistingEdges: async () => {
          throw new Error("query err")
        },
      },
      PROJECT,
      { embeddingConfig: { ...prevEmb, enabled: false } },
      1_700_000_000_001,
    )
    expect(rep2.consistent).toBe(true)
    expect(promoteSpy).toHaveBeenCalledWith(expect.objectContaining({ revision: 1 }))
    useWikiStore.setState({ embeddingConfig: prevEmb })
  })

  it("activateCanonDualMigration 覆盖空路径、legacy 保护/强开、队列阻塞与 setMode 各回退分支", async () => {
    await expect(activateCanonDualMigration("  ")).rejects.toThrow("open project path")

    type ActivateCanonDualMigrationDeps = NonNullable<Parameters<typeof activateCanonDualMigration>[1]>
    const emptyDeps = (overrides: Partial<ActivateCanonDualMigrationDeps> = {}): Partial<ActivateCanonDualMigrationDeps> => ({
      backfill: {
        listSnapshotsDir: async () => [],
        readSnapshotText: async () => "{}",
        dualWrite: makeMockDualWrite(),
      },
      loadStatus: async () => null,
      setMigrationMode: async () => ({ schema_version: "1", canon_migration: "dual" } as NovelSessionStatus),
      loadPending: async () => [],
      ...overrides,
    })

    const legacyPreserved = await activateCanonDualMigration(
      PROJECT,
      emptyDeps({ loadStatus: async () => ({ canon_migration: "legacy" } as NovelSessionStatus) }),
    )
    expect(legacyPreserved).toMatchObject({ activated: false, reason: "explicit_legacy_preserved" })

    const forcedOk = await activateCanonDualMigration(
      PROJECT,
      emptyDeps({ loadStatus: async () => ({ canon_migration: "legacy" } as NovelSessionStatus) }),
      { force: true, firstChapter: 1, exclusiveUpperBound: 10 },
    )
    expect(forcedOk).toMatchObject({ activated: true, reason: "activated" })

    // backfill 不一致且 loadPending 抛错时回退 factsQueued
    const queuedOutcome: CanonWriteOutcome = {
      digest: "d1",
      legacy: { ok: true },
      canon: { ok: false, error: "fail" },
      consistent: false,
    }
    expect(queuedOutcome.consistent).toBe(false)
    const inconsistent = await activateCanonDualMigration(
      PROJECT,
      emptyDeps({
        backfill: {
          listSnapshotsDir: async () => [{ name: "001.snapshot.json", path: `${PROJECT}/.novel/snapshots/001.snapshot.json`, is_dir: false }],
          readSnapshotText: async () => JSON.stringify({ chapterNumber: 1, newCanonFacts: ["甲|有|乙"] }),
          dualWrite: makeMockDualWrite({
            writeCanon: async () => ({ ok: false, error: "down" }),
          }),
        },
        loadPending: async () => {
          throw new Error("read pending fail")
        },
      }),
    )
    expect(inconsistent).toMatchObject({ activated: false, reason: "backfill_inconsistent" })
    expect(inconsistent.pendingQueueLength).toBeGreaterThan(0)

    const nonEmptyQueue = await activateCanonDualMigration(
      PROJECT,
      emptyDeps({
        loadPending: async () => [
          {
            digest: "d1",
            createdAt: 0,
            attempts: 1,
            nextRetryAt: 0,
            lastError: "e",
            legacyPayload: {},
            canonPayload: { kind: "episode", episode: { id: "e1", chapter_number: 1, entity_id: "c1", summary: "s", digest: "d1" } },
          },
        ],
      }),
    )
    expect(nonEmptyQueue).toMatchObject({ activated: false, reason: "pending_queue_non_empty", pendingQueueLength: 1 })

    const alreadyDual = await activateCanonDualMigration(
      PROJECT,
      emptyDeps({
        loadStatus: async () => ({ canon_migration: "dual" } as NovelSessionStatus),
        setMigrationMode: async () => null,
      }),
    )
    expect(alreadyDual).toMatchObject({ activated: true, reason: "already_dual" })

    const raceDual = await activateCanonDualMigration(
      PROJECT,
      emptyDeps({
        loadStatus: vi
          .fn<() => Promise<NovelSessionStatus | null>>()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce({ canon_migration: "dual" } as NovelSessionStatus),
        setMigrationMode: async () => null,
      }),
    )
    expect(raceDual).toMatchObject({ activated: true, reason: "already_dual" })

    const raceLegacy = await activateCanonDualMigration(
      PROJECT,
      emptyDeps({
        loadStatus: vi
          .fn<() => Promise<NovelSessionStatus | null>>()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce({ canon_migration: "legacy" } as NovelSessionStatus),
        setMigrationMode: async () => null,
      }),
    )
    expect(raceLegacy).toMatchObject({ activated: false, reason: "explicit_legacy_preserved" })

    const skippedPersist = await activateCanonDualMigration(
      PROJECT,
      emptyDeps({
        loadStatus: async () => null,
        setMigrationMode: async () => null,
      }),
    )
    expect(skippedPersist).toMatchObject({ activated: false, reason: "status_persist_skipped" })
  })

  it("defaultCanonBackfillDeps writeCanon 覆盖 supersede/episode 缺省字段、默认激活依赖与 diverge 配对边界", async () => {
    invokeMock.mockResolvedValue({ ok: true })
    const def = defaultCanonBackfillDeps()
    const supWithDigest = await def.dualWrite.writeCanon(
      PROJECT,
      {
        kind: "supersede",
        request: {
          old_edge_ids: ["old-a"],
          cap_chapter: 2,
          caused_by: "test-backfill",
          new_edges: [{ id: "new-a", source_id: "林澈", predicate: "持有", target_id: "玉佩" }],
        },
      },
    )
    expect(supWithDigest).toEqual({ ok: true })

    const epMinimal = await def.dualWrite.writeCanon(
      PROJECT,
      {
        kind: "episode",
        episode: {
          id: " ",
          chapter_number: 2,
          entity_id: 99 as unknown as string,
          summary: "摘要",
        },
      },
    )
    expect(epMinimal).toEqual({
      ok: false,
      error: expect.stringContaining("episode.id"),
    })

    const epNoOpDigest = await def.dualWrite.writeCanon(
      PROJECT,
      {
        kind: "episode",
        episode: {
          id: "ep-ch3-ok",
          chapter_number: 2,
          entity_id: "chapter-3",
          summary: "摘要二",
        },
      },
    )
    expect(epNoOpDigest).toEqual({ ok: true })

    let writtenStatusJson = ""
    listDirectoryMock.mockResolvedValueOnce([])
    writeFileAtomicMock.mockImplementation(async (path: string, content: string) => {
      if (path.endsWith("status.json")) writtenStatusJson = content
    })
    readFileMock.mockImplementation(async (path: string) => {
      if (path.endsWith("status.json")) {
        if (writtenStatusJson) return writtenStatusJson
        throw Object.assign(new Error("ENOENT: no status file"), { code: "ENOENT" })
      }
      return ""
    })
    const defaultAct = await activateCanonDualMigration(PROJECT)
    expect(defaultAct).toMatchObject({ activated: true, reason: "activated" })

    const rawDivergeSnap = normalizeChapterSnapshot({
      chapterId: "chapter-1",
      chapterNumber: 1,
      newCanonFacts: ["甲:有:乙"],
    })
    if (!rawDivergeSnap) throw new Error("expected snapshot")
    const ops = await buildBackfillOps(rawDivergeSnap)
    vi.spyOn(CanonGraphClient, "queryEpisodesByChapter").mockResolvedValueOnce({
      episodes: [
        { id: "ch1-ep-aaaaaaaaaaaa", digest: "stale-only-1" },
        { id: "ch1-ep-bbbbbbbbbbbb", digest: "stale-only-2" },
      ],
    } as Awaited<ReturnType<typeof CanonGraphClient.queryEpisodesByChapter>>)
    const divs = await detectSupersedeDivergences(PROJECT, 1, ops)
    expect(divs.length).toBeGreaterThanOrEqual(2)
  })

  it("Wave 28: covers belief-only buildBackfillOps, empty options, prior-matched & non-superseded same-chapter edges, empty episode digest, non-array/invalidated store edges, and embeddingConfig passthrough", async () => {
    // 1. 仅 beliefFacts（newCanonFacts 为空）-> 命中 episodeOps/worldFactDrafts 空数组分支 (L302/L345) + 空 options (L395 false)
    const beliefOnlySnap = normalizeChapterSnapshot({
      chapterId: "chapter-2",
      chapterNumber: 2,
      newCanonFacts: [],
      beliefFacts: [
        { subject: "林澈", predicate: "怀疑", object: "掌门", holder: "林澈", provenance: "观察", chapterNumber: 2 },
      ],
    })
    if (!beliefOnlySnap) throw new Error("expected beliefOnlySnap")
    const beliefOps = await buildBackfillOps(beliefOnlySnap, {})
    expect(beliefOps).toHaveLength(1)
    expect(beliefOps[0]?.canonPayload.kind).toBe("supersede")

    // 2. resolveOldEdgeIds: 既有跨章匹配边 (L422 matched.has continue) + 同章未列入 supersededFacts 边 (L434 false)
    const ch2Snap = normalizeChapterSnapshot({
      chapterId: "chapter-2",
      chapterNumber: 2,
      newCanonFacts: ["林澈:持有:玄剑"],
    })
    if (!ch2Snap) throw new Error("expected ch2Snap")
    const mixedEdges: RawCanonEdge[] = [
      {
        id: "ch1-prior-edge",
        source_id: "林澈",
        target_id: "旧木剑",
        predicate: "持有",
        edge_kind: "world_fact",
        valid_at: 1,
        invalid_at: null,
        source_chapter: 1,
        revealed_at: 1,
        known_by: [],
        modality: "assertive",
        digest: "d-ch1",
        archived: false,
      },
      {
        id: "ch2-unrelated-same-ch",
        source_id: "林澈",
        target_id: "青锋剑",
        predicate: "持有",
        edge_kind: "world_fact",
        valid_at: 2,
        invalid_at: null,
        source_chapter: 2,
        revealed_at: 2,
        known_by: [],
        modality: "assertive",
        digest: "d-ch2-keep",
        archived: false,
      },
    ]
    const opsSup = await buildBackfillOps(ch2Snap, {
      existingEdges: mixedEdges,
      includeSameChapterConflict: false,
      supersededFacts: new Set(["other-edge-id"]),
    })
    const wfSup = opsSup.find((o) => o.canonPayload.kind === "supersede")
    expect(wfSup?.canonPayload.kind).toBe("supersede")
    if (wfSup?.canonPayload.kind === "supersede") {
      expect(wfSup.canonPayload.request.old_edge_ids).toEqual(["ch1-prior-edge"])
    }

    // 3. detectSupersedeDivergences 含空 digest episode (L565 false)
    vi.spyOn(CanonGraphClient, "queryEpisodesByChapter").mockResolvedValueOnce({
      episodes: [{ id: "ch2-ep-cccccccccccc", digest: "" }],
    } as Awaited<ReturnType<typeof CanonGraphClient.queryEpisodesByChapter>>)
    const emptyDigestDivs = await detectSupersedeDivergences(PROJECT, 2, opsSup)
    expect(Array.isArray(emptyDigestDivs)).toBe(true)

    // 4. backfillCanonHistory: queryExistingEdges 返回非数组 (L832 false) 与跨章重复返回已作废旧边 (L835 true)
    const snapMap: Record<string, string> = {
      [`${PROJECT}/.novel/snapshots/001.snapshot.json`]: JSON.stringify({
        chapterId: "chapter-1",
        chapterNumber: 1,
        newCanonFacts: ["林澈:持有:铁剑"],
      }),
      [`${PROJECT}/.novel/snapshots/002.snapshot.json`]: JSON.stringify({
        chapterId: "chapter-2",
        chapterNumber: 2,
        newCanonFacts: ["林澈:持有:玄剑"],
      }),
      [`${PROJECT}/.novel/snapshots/003.snapshot.json`]: JSON.stringify({
        chapterId: "chapter-3",
        chapterNumber: 3,
        newCanonFacts: ["林澈:持有:神剑"],
      }),
    }
    const staleEdge: RawCanonEdge = {
      id: "stale-store-edge",
      source_id: "林澈",
      target_id: "竹剑",
      predicate: "持有",
      edge_kind: "world_fact",
      valid_at: 1,
      invalid_at: null,
      source_chapter: 1,
      revealed_at: 1,
      known_by: [],
      modality: "assertive",
      digest: "d-stale",
      archived: false,
    }
    let queryCall = 0
    vi.spyOn(PromotionBridge, "promote").mockResolvedValue({ ok: true } as unknown as Awaited<ReturnType<typeof PromotionBridge.promote>>)
    vi.spyOn(PromotionBridge, "promotionAudit").mockResolvedValue({
      consistent: true,
      recordWithoutEntry: [],
      entryWithoutRecord: [],
    } as unknown as Awaited<ReturnType<typeof PromotionBridge.promotionAudit>>)
    vi.spyOn(CanonGraphClient, "queryEpisodesByChapter").mockResolvedValue({
      episodes: [],
      total: 0,
      max_revision: 0,
    })
    const deps: CanonBackfillDeps = {
      listSnapshotsDir: async () => [
        { name: "001.snapshot.json", path: `${PROJECT}/.novel/snapshots/001.snapshot.json`, is_dir: false },
        { name: "002.snapshot.json", path: `${PROJECT}/.novel/snapshots/002.snapshot.json`, is_dir: false },
        { name: "003.snapshot.json", path: `${PROJECT}/.novel/snapshots/003.snapshot.json`, is_dir: false },
      ],
      readSnapshotText: async (p) => snapMap[p] ?? "",
      dualWrite: makeMockDualWrite(),
      queryExistingEdges: async () => {
        queryCall += 1
        if (queryCall === 1) return [staleEdge]
        if (queryCall === 2) return [staleEdge]
        return null as unknown as RawCanonEdge[]
      },
    }
    const report = await backfillCanonHistory(deps, PROJECT)
    expect(report.selectedChapters).toEqual([1, 2, 3])
    expect(report.consistent).toBe(true)
    expect(queryCall).toBe(3)

    // 5. activateCanonDualMigration 透传 embeddingConfig (L1115)
    let savedStatus = ""
    listDirectoryMock.mockResolvedValueOnce([])
    writeFileAtomicMock.mockImplementation(async (p: string, content: string) => {
      if (p.endsWith("status.json")) savedStatus = content
    })
    readFileMock.mockImplementation(async (p: string) => {
      if (p.endsWith("status.json")) {
        if (savedStatus) return savedStatus
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" })
      }
      return ""
    })
    const actRes = await activateCanonDualMigration(PROJECT, undefined, {
      embeddingConfig: { enabled: true, endpoint: "http://e", apiKey: "k", model: "m" },
    })
    expect(actRes.activated).toBe(true)
  })
})

describe("canon-backfill (Wave 30 branch coverage)", () => {
  it("覆盖 promoteBackfilledChapterEpisodes 缺省 entity_id/id/digest 与非法 chapter_number 回退，以及 ops 为空 no-facts 分支", async () => {
    const snapJson = JSON.stringify({
      chapterId: "chapter-2",
      chapterNumber: 2,
      newCanonFacts: ["林澈:位于:雾港"],
    })
    const promoteSpy = vi.spyOn(PromotionBridge, "promote").mockResolvedValue({
      ok: true,
    } as unknown as Awaited<ReturnType<typeof PromotionBridge.promote>>)
    vi.spyOn(PromotionBridge, "promotionAudit").mockResolvedValue({
      consistent: true,
      recordWithoutEntry: [],
      entryWithoutRecord: [],
    } as unknown as Awaited<ReturnType<typeof PromotionBridge.promotionAudit>>)
    vi.spyOn(CanonGraphClient, "queryEpisodesByChapter").mockResolvedValue({
      episodes: [],
      total: 0,
      max_revision: 0,
    })

    const deps: CanonBackfillDeps = {
      listSnapshotsDir: async () => [
        { name: "002.snapshot.json", path: `${PROJECT}/.novel/snapshots/002.snapshot.json`, is_dir: false },
      ],
      readSnapshotText: async () => snapJson,
      dualWrite: makeMockDualWrite(),
      queryExistingEdges: async () => [],
    }

    try {
      // 1) candidateKeys 非空但 buildBackfillOps 产出 0 条 -> L637 status="no-facts"
      opsOverride.episodeOps = []
      opsOverride.emptyDrafts = true
      const emptyOpsReport = await backfillCanonHistory(deps, PROJECT)
      expect(emptyOpsReport.perChapter[0]?.status).toBe("no-facts")

      // 2) episode 缺失 id/entity_id、非法 chapter_number=0、有/无 digest -> L545/L552/L553/L563/L573
      opsOverride.episodeOps = [
        {
          digest: "abcdef0123456789ffff",
          content: {},
          legacyPayload: {},
          canonPayload: {
            kind: "episode",
            episode: {
              id: "",
              entity_id: undefined,
              chapter_number: 0,
            } as unknown as Extract<CanonDualWriteOp["canonPayload"], { kind: "episode" }>["episode"],
          },
        },
        {
          digest: "",
          content: {},
          legacyPayload: {},
          canonPayload: {
            kind: "episode",
            episode: {
              id: "   ",
              entity_id: "ch2-custom",
              chapter_number: 2,
            } as unknown as Extract<CanonDualWriteOp["canonPayload"], { kind: "episode" }>["episode"],
          },
        },
      ]
      opsOverride.emptyDrafts = true
      const report = await backfillCanonHistory(deps, PROJECT)
      expect(report.perChapter[0]?.status).toBe("backfilled")
      expect(promoteSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          chapterId: "ch0",
          chapterNumber: 2,
          entity: "ch2-ep-abcdef012345",
          contentDigestPrefix: "abcdef0123456789",
        }),
      )
      expect(promoteSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          chapterId: "ch2-custom",
          chapterNumber: 2,
          entity: "ch2-custom",
          contentDigestPrefix: undefined,
        }),
      )
    } finally {
      opsOverride.episodeOps = null
      opsOverride.emptyDrafts = false
    }
  })

  it("覆盖 extractEpisodeFactText 非 summary 兜底与 createSemanticDigestClaimer 同键多桶/槽位认领分支", async () => {
    const queryEpSpy = vi.spyOn(CanonGraphClient, "queryEpisodesByChapter")
    const ops: CanonDualWriteOp[] = [
      {
        digest: "dig-sem-1",
        content: { fact: "林澈:位于:青石镇" },
        legacyPayload: {},
        canonPayload: {
          kind: "episode",
          episode: { id: "ch2-ep-111111111111", chapter_number: 2, entity_id: "ch2", summary: 123 as unknown as string },
        },
      },
      {
        digest: "dig-sem-2",
        content: { fact: "林澈:位于:青石镇" },
        legacyPayload: {},
        canonPayload: {
          kind: "episode",
          episode: { id: "ch2-ep-222222222222", chapter_number: 2, entity_id: "ch2", summary: undefined as unknown as string },
        },
      },
      {
        digest: "dig-nonstring-fact",
        content: { fact: 999 },
        legacyPayload: {},
        canonPayload: {
          kind: "episode",
          episode: { id: "ch2-ep-333333333333", chapter_number: 2, entity_id: "ch2", summary: undefined as unknown as string },
        },
      },
      {
        digest: "dig-null-content",
        content: null,
        legacyPayload: {},
        canonPayload: {
          kind: "episode",
          episode: { id: "ch2-ep-444444444444", chapter_number: 2, entity_id: "ch2", summary: undefined as unknown as string },
        },
      },
    ]

    queryEpSpy.mockResolvedValueOnce({
      episodes: [
        { id: "ch2-ep-aaaa11111111", digest: "old-dig-1", summary: "林澈:位于:青石镇" },
        { id: "ch2-ep-bbbb22222222", digest: "old-dig-2", summary: "林澈:位于:青石镇" },
        { id: "ch2-fact2", digest: "old-slot-2", summary: "完全不相关的旧摘要" },
        { id: "ch2-fact3", digest: "old-slot-3", summary: "" },
      ],
    } as unknown as Awaited<ReturnType<typeof CanonGraphClient.queryEpisodesByChapter>>)

    const divs = await detectSupersedeDivergences(PROJECT, 2, ops)
    expect(divs).toHaveLength(4)
    expect(divs.map((d) => d.newDigest)).toEqual(
      expect.arrayContaining(["dig-sem-1", "dig-sem-2", "dig-nonstring-fact", "dig-null-content"]),
    )
  })
})
