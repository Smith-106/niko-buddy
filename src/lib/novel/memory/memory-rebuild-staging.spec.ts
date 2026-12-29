// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ChapterSnapshot } from "../chapter/chapter-ingest"
import type { NovelSessionStatus } from "../novel-session-status"
import { PROJECTION_REGISTRY } from "../projection-status-ledger"
import {
  RebuildBlockedByPendingWritebackError,
  assertNoPendingWritebackForRebuild,
  collectPendingWritebackReasons,
  computeSnapshotChapterDigest,
  rebuildStagingDirPath,
  rebuildStagingManifestPath,
  runStagedMemoryRebuild,
  type StagedRebuildManifest,
} from "./memory-rebuild-staging"
import { computeSourceReceiptHash } from "./source-taint-tracker"

function makeSnapshot(chapterNumber: number, summary: string): ChapterSnapshot {
  return {
    chapterId: `ch-${chapterNumber}`,
    chapterNumber,
    chapterTitle: `第${chapterNumber}章`,
    summary,
    characters: ["林风"],
    locations: ["青云宗"],
    organizations: [],
    items: [],
    events: [`事件${chapterNumber}`],
    characterStateChanges: [],
    relationshipChanges: [],
    knowledgeChanges: [],
    foreshadowingChanges: [],
    newCanonFacts: [`林风在第${chapterNumber}章突破`],
    timelineEvents: [],
    conflicts: [],
    endingHook: "",
    beliefFacts: [],
    hypothesisFacts: [],
    graphNodes: [],
    graphEdges: [],
    extractedAt: "2026-12-23T00:00:00.000Z",
    snapshotId: `snap-${chapterNumber}`,
    revision: 1,
  } as unknown as ChapterSnapshot
}

function makeStatus(overrides: Partial<NovelSessionStatus>): NovelSessionStatus {
  return {
    schema_version: "1",
    session_id: "sess-1",
    source: "deep_chapter_generation",
    created_at: "2026-12-23T00:00:00.000Z",
    updated_at: "2026-12-23T00:00:00.000Z",
    status: "completed",
    active_step_index: null,
    current_task: {
      task_id: "t1",
      conversation_id: "c1",
      user_request: "写一章",
      checkpoint_stage: "completed",
      status: "completed",
    },
    draft: {
      draft_id: "d1",
      file_path: ".novel/drafts/d1.json",
      draft_status: "accepted",
      updated_at: "2026-12-23T00:00:00.000Z",
    },
    decision_gates: {} as NovelSessionStatus["decision_gates"],
    evidence_refs: [],
    ...overrides,
  }
}

describe("memory-rebuild-staging (W2-1)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // 确保注册表有可控的测试投影条目（如尚未加载 chapter-ingest，注入 2 个标准 store 条目）
    if (!PROJECTION_REGISTRY.chapter_summaries) {
      PROJECTION_REGISTRY.chapter_summaries = {
        category: "fold_rebuildable",
        rebuildable: true,
        file: "chapter-summaries.json",
        createEmpty: () => ({ chapters: [] as number[] }),
        applyToStore: (store, snap) => {
          const prev = store as { chapters: number[] }
          return { chapters: [...prev.chapters, snap.chapterNumber] }
        },
      }
    }
  })

  it("blocks rebuild when status.json has running session, pending/confirming draft, or pending external draft", async () => {
    expect(collectPendingWritebackReasons(null)).toEqual([])
    expect(collectPendingWritebackReasons(makeStatus({}))).toEqual([])

    const running = makeStatus({ status: "running" })
    expect(collectPendingWritebackReasons(running)).toHaveLength(1)
    await expect(
      assertNoPendingWritebackForRebuild("/proj", async () => running),
    ).rejects.toBeInstanceOf(RebuildBlockedByPendingWritebackError)

    const pendingDraft = makeStatus({
      draft: {
        draft_id: "d-pending",
        file_path: ".novel/drafts/d-pending.json",
        draft_status: "pending",
        updated_at: "2026-12-23T00:00:00.000Z",
      },
    })
    expect(collectPendingWritebackReasons(pendingDraft)[0]).toContain("d-pending")

    const readyDraft = makeStatus({
      draft: {
        draft_id: "",
        file_path: ".novel/drafts/d1.json",
        draft_status: "ready",
        updated_at: "2026-12-23T00:00:00.000Z",
      },
      external_draft_states: {
        ext1: { draft_status: "pending" } as unknown as NonNullable<NovelSessionStatus["external_draft_states"]>[string],
        ext2: { draft_status: "accepted" } as unknown as NonNullable<NovelSessionStatus["external_draft_states"]>[string],
        ext3: { draft_status: "ready" } as unknown as NonNullable<NovelSessionStatus["external_draft_states"]>[string],
      },
    })
    const reasons = collectPendingWritebackReasons(readyDraft)
    expect(reasons).toHaveLength(3)
    expect(reasons[0]).toContain("ready")
    expect(reasons[1]).toContain("ext1")
    expect(reasons[2]).toContain("ext3")
  })

  it("sanitizes jobId paths and produces deterministic snapshot digests", () => {
    expect(rebuildStagingDirPath("C:\\book\\", "job/1:test")).toBe(
      "C:/book/.novel/.rebuild-staging/job-1-test",
    )
    expect(rebuildStagingManifestPath("/book", "   ")).toBe(
      "/book/.novel/.rebuild-staging/default/manifest.json",
    )
    const s1 = makeSnapshot(1, "序章")
    expect(computeSnapshotChapterDigest(s1)).toBe(computeSnapshotChapterDigest(s1))
    expect(computeSnapshotChapterDigest(s1)).not.toBe(
      computeSnapshotChapterDigest(makeSnapshot(1, "序章改")),
    )
  })

  it("leaves live layer untouched on mid-rebuild crash and resumes cleanly from last completed chapter", async () => {
    const fsMap = new Map<string, string>()
    const liveCommits: Array<Array<[string, string]>> = []
    const deps = {
      loadStatus: async () => makeStatus({}),
      readFile: async (p: string) => {
        const hit = fsMap.get(p)
        if (hit === undefined) throw new Error(`ENOENT: ${p}`)
        return hit
      },
      writeFileAtomic: async (p: string, c: string) => {
        fsMap.set(p, c)
      },
      writeFilesAtomic: async (files: Array<[string, string]>) => {
        if (files.some(([p]) => !p.includes("/.rebuild-staging/"))) {
          liveCommits.push(files)
        }
        for (const [p, c] of files) fsMap.set(p, c)
      },
      createDirectory: async () => {},
    }

    const snapshots = [makeSnapshot(2, "第二章摘要"), makeSnapshot(1, "第一章摘要")]
    const onlyIds = new Set(["chapter_summaries", "summary_structured_memory"])

    // 第一次运行：在第 2 章（idx=1）注入异常
    await expect(
      runStagedMemoryRebuild("/proj", {
        jobId: "job-resume-1",
        now: "2026-12-23T01:00:00.000Z",
        snapshots,
        onlyIds,
        onChapterStaged: (_snap, idx) => {
          if (idx === 1) throw new Error("injected disk error at chapter 2")
        },
        deps,
      }),
    ).rejects.toThrow("injected disk error at chapter 2")

    // 正式层零污染：writeFilesAtomic 从未被调用
    expect(liveCommits).toHaveLength(0)
    const manifestPath = rebuildStagingManifestPath("/proj", "job-resume-1")
    const savedManifest = JSON.parse(fsMap.get(manifestPath)!) as StagedRebuildManifest
    expect(savedManifest.status).toBe("staging")
    expect(savedManifest.completedChapterCount).toBe(1)
    expect(savedManifest.chapterDigests[0]!.chapterNumber).toBe(1)

    // 第二次运行：带同 jobId 断点续传，仅处理剩余的第 2 章并一次性原子提交
    const stagedOrder: number[] = []
    const result = await runStagedMemoryRebuild("/proj", {
      jobId: "job-resume-1",
      now: "2026-12-23T01:05:00.000Z",
      snapshots,
      onlyIds,
      onChapterStaged: (snap) => {
        stagedOrder.push(snap.chapterNumber)
      },
      deps,
    })

    expect(stagedOrder).toEqual([2])
    expect(result.resumedFromChapter).toBe(1)
    expect(result.processedChapters).toBe(1)
    expect(liveCommits).toHaveLength(1)
    expect(result.rebuiltProjectionIds).toContain("chapter_summaries")
    expect(result.rebuiltProjectionIds).toContain("summary_structured_memory")
    expect(result.writtenLivePaths).toContain("/proj/.novel/summaries-store.json")
    expect(result.writtenLivePaths).not.toContain("/proj/.novel/chapter-summaries.json")
    expect(result.writtenLivePaths).toContain("/proj/wiki/memory/chapter-snapshots.md")

    const finalManifest = JSON.parse(fsMap.get(manifestPath)!) as StagedRebuildManifest
    expect(finalManifest.status).toBe("committed")
  })

  it("restarts cleanly when staging manifest is corrupt, mismatched, or resume=false", async () => {
    const fsMap = new Map<string, string>()
    const manifestPath = rebuildStagingManifestPath("/proj", "job-mismatch")
    fsMap.set(
      manifestPath,
      JSON.stringify({
        schemaVersion: 1,
        jobId: "job-mismatch",
        status: "staging",
        totalChapters: 1,
        completedChapterCount: 1,
        chapterDigests: [{ chapterNumber: 1, digest: "stale-digest" }],
        stagedProjectionIds: ["chapter_summaries"],
        updatedAt: "2026-12-23T00:00:00.000Z",
      }),
    )

    const liveCommits: Array<Array<[string, string]>> = []
    const deps = {
      loadStatus: async () => null,
      readFile: async (p: string) => {
        const hit = fsMap.get(p)
        if (hit === undefined) throw new Error("ENOENT")
        return hit
      },
      writeFileAtomic: async (p: string, c: string) => {
        fsMap.set(p, c)
      },
      writeFilesAtomic: async (files: Array<[string, string]>) => {
        if (files.some(([p]) => !p.includes("/.rebuild-staging/"))) {
          liveCommits.push(files)
        }
        for (const [p, c] of files) fsMap.set(p, c)
      },
      createDirectory: async () => {},
      loadSnapshots: async () => [makeSnapshot(1, "第一章")],
    }

    const res1 = await runStagedMemoryRebuild("/proj", {
      jobId: "job-mismatch",
      onlyIds: new Set(["chapter_summaries"]),
      deps,
    })
    expect(res1.resumedFromChapter).toBe(0)
    expect(res1.processedChapters).toBe(1)
    expect(liveCommits).toHaveLength(1)

    // resume=false 与空 onlyIds（跳过所有投影）也能安全完成
    const res2 = await runStagedMemoryRebuild("/proj", {
      jobId: "job-empty",
      onlyIds: new Set(["non_existent_projection"]),
      resume: false,
      snapshots: [],
      deps,
    })
    expect(res2.writtenLivePaths).toEqual([])
    expect(liveCommits).toHaveLength(1)

    // 投影子集变更 / 非 staging 状态 / payloads.staged 损坏 均安全回退为从头重建
    fsMap.set(
      manifestPath,
      JSON.stringify({
        schemaVersion: 1,
        jobId: "job-mismatch",
        status: "staging",
        totalChapters: 1,
        completedChapterCount: 1,
        chapterDigests: [{ chapterNumber: 1, digest: computeSnapshotChapterDigest(makeSnapshot(1, "第一章")) }],
        stagedProjectionIds: ["other_projection"],
        updatedAt: "2026-12-23T00:00:00.000Z",
      }),
    )
    const res3 = await runStagedMemoryRebuild("/proj", {
      jobId: "job-mismatch",
      onlyIds: new Set(["chapter_summaries"]),
      snapshots: [makeSnapshot(1, "第一章")],
      deps,
    })
    expect(res3.resumedFromChapter).toBe(0)

    const payloadsPath = `${rebuildStagingDirPath("/proj", "job-bad-payload")}/payloads.staged`
    const badManifestPath = rebuildStagingManifestPath("/proj", "job-bad-payload")
    const s1 = makeSnapshot(1, "第一章")
    fsMap.set(
      badManifestPath,
      JSON.stringify({
        schemaVersion: 1,
        jobId: "job-bad-payload",
        status: "staging",
        totalChapters: 1,
        completedChapterCount: 1,
        chapterDigests: [{ chapterNumber: 1, digest: computeSnapshotChapterDigest(s1) }],
        stagedProjectionIds: ["chapter_summaries"],
        updatedAt: "2026-12-23T00:00:00.000Z",
      }),
    )
    fsMap.set(payloadsPath, JSON.stringify({ schemaVersion: 2, stores: null }))
    const res4 = await runStagedMemoryRebuild("/proj", {
      jobId: "job-bad-payload",
      onlyIds: new Set(["chapter_summaries"]),
      snapshots: [s1],
      deps,
    })
    expect(res4.resumedFromChapter).toBe(0)

    fsMap.set(badManifestPath, JSON.stringify({ schemaVersion: 1, status: "committed" }))
    const res5 = await runStagedMemoryRebuild("/proj", {
      jobId: "job-bad-payload",
      onlyIds: new Set(["chapter_summaries"]),
      snapshots: [s1],
      deps,
    })
    expect(res5.resumedFromChapter).toBe(0)

    // 验证 fold-registry 薄包装入口 rebuildFromCommittedSnapshotStaged 与默认全量投影（无 onlyIds/jobId/now）
    const { rebuildFromCommittedSnapshotStaged } = await import("../chapter/chapter-ingest-fold-registry")
    const sNoId = { ...s1, snapshotId: undefined } as unknown as ChapterSnapshot
    expect(computeSnapshotChapterDigest(sNoId)).toHaveLength(64)
    const viaWrapper = await rebuildFromCommittedSnapshotStaged("/proj", {
      snapshots: [sNoId],
      deps,
    })
    expect(viaWrapper.jobId).toBe("default")
    expect(viaWrapper.processedChapters).toBe(1)
    expect(viaWrapper.rebuiltProjectionIds).toContain("summary_structured_memory")
  })

  it("prevents double-fold on split-write staging corruption and preserves cognition-state telemetry buckets", async () => {
    const prevCognition = PROJECTION_REGISTRY.cognition
    PROJECTION_REGISTRY.cognition = {
      category: "fold_rebuildable",
      rebuildable: true,
      file: "cognition-state.json",
      createEmpty: () => ({ entries: [] as number[] }),
      applyToStore: (store, snap) => {
        const prev = store as { entries: number[] }
        return { entries: [...prev.entries, snap.chapterNumber] }
      },
    }
    try {
      const fsMap = new Map<string, string>()
      // 磁盘已采集的三个遥测桶必须完整保留
      fsMap.set(
        "/proj/.novel/cognition-state.json",
        JSON.stringify({
          entries: [],
          routingROIBuckets: [{ key: "r1", hits: 3 }],
          exemplarABuckets: [{ key: "e1", wins: 2 }],
          rewriteRateABuckets: [{ key: "w1", rate: 0.1 }],
        }),
      )
      const s1 = makeSnapshot(1, "第一章")
      const s2 = makeSnapshot(2, "第二章")
      const jobId = "job-split-corrupt"
      const manifestPath = rebuildStagingManifestPath("/proj", jobId)
      const payloadsPath = `${rebuildStagingDirPath("/proj", jobId)}/payloads.staged`

      // 模拟分裂写损坏：payloads.staged 已写入第 2 章结果，而 manifest.json 仅停留在第 1 章（摘要失配）
      fsMap.set(
        payloadsPath,
        JSON.stringify({
          schemaVersion: 1,
          completedChapterCount: 2,
          lastChapterDigest: computeSnapshotChapterDigest(s2),
          stores: { cognition: { entries: [1, 2] } },
        }),
      )
      fsMap.set(
        manifestPath,
        JSON.stringify({
          schemaVersion: 1,
          jobId,
          status: "staging",
          totalChapters: 2,
          completedChapterCount: 1,
          chapterDigests: [{ chapterNumber: 1, digest: computeSnapshotChapterDigest(s1) }],
          stagedProjectionIds: ["cognition"],
          payloadDigest: "stale-digest-mismatch",
          updatedAt: "2026-12-23T00:00:00.000Z",
        }),
      )

      const deps = {
        loadStatus: async () => null,
        readFile: async (p: string) => {
          const hit = fsMap.get(p)
          if (hit === undefined) throw new Error(`ENOENT: ${p}`)
          return hit
        },
        writeFileAtomic: async (p: string, c: string) => {
          fsMap.set(p, c)
        },
        writeFilesAtomic: async (files: Array<[string, string]>) => {
          for (const [p, c] of files) fsMap.set(p, c)
        },
        createDirectory: async () => {},
      }

      const res = await runStagedMemoryRebuild("/proj", {
        jobId,
        onlyIds: new Set(["cognition"]),
        snapshots: [s1, s2],
        deps,
      })

      // 摘要失配必须丢弃损坏暂存并从头重建，绝不产生双倍 fold ([1, 2, 2])
      expect(res.resumedFromChapter).toBe(0)
      expect(res.processedChapters).toBe(2)
      const savedContainer = JSON.parse(fsMap.get("/proj/.novel/characters-store.json")!) as {
        version: number
        domain: string
        cognitionState: {
          entries: number[]
          routingROIBuckets: unknown[]
          exemplarABuckets: unknown[]
          rewriteRateABuckets: unknown[]
        }
      }
      expect(savedContainer.domain).toBe("characters")
      expect(savedContainer.cognitionState.entries).toEqual([1, 2])
      expect(savedContainer.cognitionState.routingROIBuckets).toEqual([{ key: "r1", hits: 3 }])
      expect(savedContainer.cognitionState.exemplarABuckets).toEqual([{ key: "e1", wins: 2 }])
      expect(savedContainer.cognitionState.rewriteRateABuckets).toEqual([{ key: "w1", rate: 0.1 }])
    } finally {
      if (prevCognition) {
        PROJECTION_REGISTRY.cognition = prevCognition
      } else {
        delete PROJECTION_REGISTRY.cognition
      }
    }
  })

  it("handles inner payload validation mismatches, zero-chapter resume, and cognition telemetry fallback branches", async () => {
    const prevCognition = PROJECTION_REGISTRY.cognition
    PROJECTION_REGISTRY.cognition = {
      category: "fold_rebuildable",
      rebuildable: true,
      file: "cognition-state.json",
      createEmpty: () => ({ entries: [] as number[], routingROIBuckets: [{ key: "fresh" }] }),
      applyToStore: (store, snap) => {
        const prev = store as { entries: number[]; routingROIBuckets: unknown[] }
        return { ...prev, entries: [...prev.entries, snap.chapterNumber] }
      },
    }
    try {
      const s1 = makeSnapshot(1, "第一章")
      const digest1 = computeSnapshotChapterDigest(s1)
      const makeDeps = (fsMap: Map<string, string>) => ({
        loadStatus: async () => null,
        readFile: async (p: string) => {
          const hit = fsMap.get(p)
          if (hit === undefined) throw new Error(`ENOENT: ${p}`)
          return hit
        },
        writeFileAtomic: async (p: string, c: string) => {
          fsMap.set(p, c)
        },
        writeFilesAtomic: async (files: Array<[string, string]>) => {
          for (const [p, c] of files) fsMap.set(p, c)
        },
        createDirectory: async () => {},
      })

      // 1) completedChapterCount !== count 与 chapterNumber 失配
      const fs1 = new Map<string, string>()
      const m1 = rebuildStagingManifestPath("/proj", "job-count-mismatch")
      fs1.set(
        m1,
        JSON.stringify({
          schemaVersion: 1,
          jobId: "job-count-mismatch",
          status: "staging",
          totalChapters: 1,
          completedChapterCount: 0,
          chapterDigests: [{ chapterNumber: 1, digest: digest1 }],
          stagedProjectionIds: ["chapter_summaries"],
          payloadDigest: "dummy",
          updatedAt: "2026-12-23T00:00:00.000Z",
        }),
      )
      const r1 = await runStagedMemoryRebuild("/proj", {
        jobId: "job-count-mismatch",
        onlyIds: new Set(["chapter_summaries"]),
        snapshots: [s1],
        deps: makeDeps(fs1),
      })
      expect(r1.resumedFromChapter).toBe(0)

      // 2) payloadDigest 校验通过，但 payloads 内部 schemaVersion / completedChapterCount / lastChapterDigest / stores 异常
      const badPayloads = [
        JSON.stringify({ schemaVersion: 2, completedChapterCount: 1, lastChapterDigest: digest1, stores: {} }),
        JSON.stringify({ schemaVersion: 1, completedChapterCount: 0, lastChapterDigest: digest1, stores: {} }),
        JSON.stringify({ schemaVersion: 1, completedChapterCount: 1, lastChapterDigest: "wrong", stores: {} }),
        JSON.stringify({ schemaVersion: 1, completedChapterCount: 1, lastChapterDigest: digest1, stores: null }),
      ]
      for (const [idx, rawPayload] of badPayloads.entries()) {
        const fsCase = new Map<string, string>()
        const jobId = `job-inner-bad-${idx}`
        const mPath = rebuildStagingManifestPath("/proj", jobId)
        const pPath = `${rebuildStagingDirPath("/proj", jobId)}/payloads.staged`
        fsCase.set(pPath, rawPayload)
        fsCase.set(
          mPath,
          JSON.stringify({
            schemaVersion: 1,
            jobId,
            status: "staging",
            totalChapters: 1,
            completedChapterCount: 1,
            chapterDigests: [{ chapterNumber: 1, digest: digest1 }],
            stagedProjectionIds: ["chapter_summaries"],
            payloadDigest: computeSourceReceiptHash([{ sourceId: "rebuild:payloads", versionOrHash: rawPayload }]),
            updatedAt: "2026-12-23T00:00:00.000Z",
          }),
        )
        const r = await runStagedMemoryRebuild("/proj", {
          jobId,
          onlyIds: new Set(["chapter_summaries"]),
          snapshots: [s1],
          deps: makeDeps(fsCase),
        })
        expect(r.resumedFromChapter).toBe(0)
        expect(r.processedChapters).toBe(1)
      }

      // 3) completedChapterCount === 0 有效恢复（命中 validated.count === 0 -> expectedLastDigest === ""）
      const fsZero = new Map<string, string>()
      const emptySummaries = PROJECTION_REGISTRY.chapter_summaries!.createEmpty!({ now: "" })
      const zeroPayload = JSON.stringify({
        schemaVersion: 1,
        completedChapterCount: 0,
        lastChapterDigest: "",
        stores: { chapter_summaries: emptySummaries },
      })
      fsZero.set(`${rebuildStagingDirPath("/proj", "job-zero")}/payloads.staged`, zeroPayload)
      fsZero.set(
        rebuildStagingManifestPath("/proj", "job-zero"),
        JSON.stringify({
          schemaVersion: 1,
          jobId: "job-zero",
          status: "staging",
          totalChapters: 1,
          completedChapterCount: 0,
          chapterDigests: [],
          stagedProjectionIds: ["chapter_summaries"],
          payloadDigest: computeSourceReceiptHash([{ sourceId: "rebuild:payloads", versionOrHash: zeroPayload }]),
          updatedAt: "2026-12-23T00:00:00.000Z",
        }),
      )
      const rZero = await runStagedMemoryRebuild("/proj", {
        jobId: "job-zero",
        onlyIds: new Set(["chapter_summaries"]),
        snapshots: [s1],
        deps: makeDeps(fsZero),
      })
      expect(rZero.processedChapters).toBe(1)

      // 4) preserveCognitionTelemetryBuckets：缺失文件（ENOENT）、非对象 JSON 数组、纯域容器读取以及已有桶不覆盖
      const fsMissingCog = new Map<string, string>()
      await runStagedMemoryRebuild("/proj", {
        jobId: "job-cog-missing",
        onlyIds: new Set(["cognition"]),
        snapshots: [s1],
        deps: makeDeps(fsMissingCog),
      })
      expect(
        JSON.parse(fsMissingCog.get("/proj/.novel/characters-store.json")!).cognitionState.routingROIBuckets,
      ).toEqual([{ key: "fresh" }])

      const fsArrayCog = new Map<string, string>()
      fsArrayCog.set("/proj/.novel/cognition-state.json", JSON.stringify([1, 2, 3]))
      await runStagedMemoryRebuild("/proj", {
        jobId: "job-cog-array",
        onlyIds: new Set(["cognition"]),
        snapshots: [s1],
        deps: makeDeps(fsArrayCog),
      })
      expect(
        JSON.parse(fsArrayCog.get("/proj/.novel/characters-store.json")!).cognitionState.routingROIBuckets,
      ).toEqual([{ key: "fresh" }])

      const fsExistingCog = new Map<string, string>()
      fsExistingCog.set(
        "/proj/.novel/characters-store.json",
        JSON.stringify({
          version: 1,
          domain: "characters",
          cognitionState: {
            routingROIBuckets: [{ key: "old-should-not-overwrite" }],
            exemplarABuckets: "not-an-array",
            rewriteRateABuckets: [{ key: "keep-old" }],
          },
          characterStates: { characters: [{ characterName: "保留兄弟切片" }], lastUpdated: "2026-12-23" },
        }),
      )
      await runStagedMemoryRebuild("/proj", {
        jobId: "job-cog-merge",
        onlyIds: new Set(["cognition"]),
        snapshots: [s1],
        deps: makeDeps(fsExistingCog),
      })
      const mergedContainer = JSON.parse(fsExistingCog.get("/proj/.novel/characters-store.json")!)
      expect(mergedContainer.cognitionState.routingROIBuckets).toEqual([{ key: "fresh" }])
      expect(mergedContainer.cognitionState.exemplarABuckets).toBeUndefined()
      expect(mergedContainer.cognitionState.rewriteRateABuckets).toEqual([{ key: "keep-old" }])
      expect(mergedContainer.characterStates.characters[0].characterName).toBe("保留兄弟切片")
    } finally {
      if (prevCognition) {
        PROJECTION_REGISTRY.cognition = prevCognition
      } else {
        delete PROJECTION_REGISTRY.cognition
      }
    }
  })
})
