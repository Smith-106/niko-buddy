// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest"
import type { ChapterDraft } from "@/lib/novel/control-plane"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
import {
  buildPendingSnapshotTask,
  getDraftAcceptJobStatus,
  launchAsyncDraftAcceptJob,
  runDraftAcceptDryRun,
  type DraftAcceptDryRunDeps,
  type DraftAcceptJobIoDeps,
} from "./draft-accept-jobs"
import type { StagedSnapshotSummary } from "./snapshot-staging-tool"

function makeDraft(overrides: Partial<ChapterDraft> = {}): ChapterDraft {
  return {
    id: "draft_ch1",
    chapterName: "第1章 开局.md",
    content: "第一章正文内容，长度充足且通过门控。",
    createdAt: 1700000001000,
    status: "draft",
    revisionRound: 1,
    adoptionGate: { status: "passed" },
    ...overrides,
  }
}

function makeStaged(chapterNumber: number, payload: Record<string, unknown>): StagedSnapshotSummary {
  return {
    chapterNumber,
    path: `/proj/.novel/staging/snapshots/ch-${chapterNumber}.json`,
    stagedAt: "2026-12-31T00:00:00.000Z",
    sha256: "a".repeat(64),
    summaryPreview: String(payload.summary ?? ""),
    rawSnapshotJson: JSON.stringify({ chapterNumber, ...payload }),
  }
}

function makeInMemoryIo(overrides: Partial<DraftAcceptJobIoDeps> = {}): {
  files: Map<string, string>
  tasks: Array<() => Promise<void>>
  io: DraftAcceptJobIoDeps
  drainTasks: () => Promise<void>
} {
  const files = new Map<string, string>()
  const tasks: Array<() => Promise<void>> = []
  let tick = 0
  const io: DraftAcceptJobIoDeps = {
    createDirectory: vi.fn(async () => {}),
    readFile: vi.fn(async (path: string) => {
      const content = files.get(path)
      if (content === undefined) throw new Error(`ENOENT: no such file ${path}`)
      return content
    }),
    writeFileAtomic: vi.fn(async (path: string, content: string) => {
      files.set(path, content)
    }),
    now: () => {
      tick += 1
      return `2026-12-31T10:00:${String(tick).padStart(2, "0")}.000Z`
    },
    scheduleBackground: (task) => {
      tasks.push(task)
    },
    ...overrides,
  }
  return {
    files,
    tasks,
    io,
    drainTasks: async () => {
      while (tasks.length > 0) {
        const next = tasks.shift()!
        await next()
      }
    },
  }
}

describe("draft-accept-jobs — #219-1 dryRun 预检与异步后台 Job 状态机", () => {
  it("runDraftAcceptDryRun 空目标列表返回 readyToCommit=false 与 NO_ELIGIBLE_DRAFTS 提示", async () => {
    const deps: DraftAcceptDryRunDeps = {
      assertLease: vi.fn(async (_pp, input) => ({
        ok: true as const,
        leaseEnforced: false,
        resource: input.resource,
      })),
    }
    const report = await runDraftAcceptDryRun(
      "/proj-empty",
      [],
      { force: false, commitStagedSnapshot: true },
      new Map(),
      deps,
    )
    expect(report.dryRun).toBe(true)
    expect(report.readyToCommit).toBe(false)
    expect(report.totalTargets).toBe(0)
    expect(report.warnings[0]?.code).toBe("NO_ELIGIBLE_DRAFTS")
  })

  it("runDraftAcceptDryRun 批量检测门控未通过、已保存、重章冲突、锁冲突、SHA不匹配与快照防毒阻断（零落盘）", async () => {
    const d1 = makeDraft({ id: "d1", chapterName: "第1章.md", status: "saved" })
    const d2a = makeDraft({ id: "d2a", chapterName: "第2章.md", adoptionGate: { status: "blocked" } })
    const d2b = makeDraft({ id: "d2b", chapterName: "第2章 修订.md" })
    const d3 = makeDraft({ id: "d3", chapterName: "第3章.md" })
    const dNoNum = makeDraft({ id: "d_nonum", chapterName: "序章无号.md" })

    const staged = new Map<number, StagedSnapshotSummary>([
      [2, makeStaged(2, { summary: "TODO" })],
      [3, makeStaged(3, { summary: "第三章林渊突围并取得古印。" })],
    ])
    const deps: DraftAcceptDryRunDeps = {
      assertLease: vi.fn<DraftAcceptDryRunDeps["assertLease"]>(async (_pp, input) => {
        if (input.resource === "chapter:3") {
          return {
            ok: false,
            code: "LEASE_CONFLICT",
            resource: input.resource,
            activeLease: {
              resource: input.resource,
              holder: "agent-other",
              etag: "etag-1",
              acquiredAt: 1700000000000,
              renewedAt: 1700000000000,
              expiresAt: 1700003600000,
              revision: 1,
            },
          }
        }
        return { ok: true, leaseEnforced: false, resource: input.resource }
      }),
      loadSnapshotSanityOptions: vi.fn(async () => ({})),
    }

    const report = await runDraftAcceptDryRun(
      "/proj-batch",
      [d1, d2a, d2b, d3, dNoNum],
      { force: false, commitStagedSnapshot: true },
      staged,
      deps,
    )

    expect(report.dryRun).toBe(true)
    expect(report.readyToCommit).toBe(false)
    expect(report.totalTargets).toBe(5)
    expect(report.blockedCount).toBe(4)
    expect(report.readyCount).toBe(1)

    const codes = report.blockingIssues.map((i) => i.code)
    expect(codes).toContain("DRAFT_ALREADY_SAVED")
    expect(codes).toContain("DRAFT_NOT_READY")
    expect(codes).toContain("DUPLICATE_CHAPTER_NUMBER")
    expect(codes).toContain("LEASE_CONFLICT")
    expect(codes.some((c) => c.startsWith("SNAPSHOT_"))).toBe(true)
    expect(report.warnings.some((w) => w.code === "CHAPTER_NUMBER_UNRESOLVED")).toBe(true)
  })

  it("runDraftAcceptDryRun 单章校验 expectedSha256、force=true 告警、canon 锁冲突与内联快照预检", async () => {
    const draft = makeDraft({
      id: "d5",
      chapterName: "第5章.md",
      content: "第五章全文内容",
      adoptionGate: { status: "unassessed" },
    })
    const realSha = await computeCheckpointDigest(draft.content)
    const deps: DraftAcceptDryRunDeps = {
      assertLease: vi.fn<DraftAcceptDryRunDeps["assertLease"]>(async (_pp, input) => {
        if (input.resource === "canon") {
          return {
            ok: false,
            code: "LEASE_CONFLICT",
            resource: "canon",
            activeLease: {
              resource: "canon",
              holder: "worker-2",
              etag: "e2",
              acquiredAt: 1700000000000,
              renewedAt: 1700000000000,
              expiresAt: 1700007200000,
              revision: 1,
            },
          }
        }
        return { ok: true, leaseEnforced: false, resource: input.resource }
      }),
    }

    const mismatch = await runDraftAcceptDryRun(
      "/proj-single",
      [draft],
      {
        force: true,
        commitStagedSnapshot: true,
        expectedSha256: "0".repeat(64),
        inlineSnapshot: { summary: "林渊于第五章斩断古锁并进入内阁。" },
      },
      new Map(),
      deps,
    )
    expect(mismatch.readyToCommit).toBe(false)
    expect(mismatch.blockingIssues.map((i) => i.code)).toContain("SHA256_MISMATCH")
    expect(mismatch.blockingIssues.map((i) => i.code)).toContain("LEASE_CONFLICT")
    expect(mismatch.warnings.map((w) => w.code)).toContain("DRAFT_FORCED_ACCEPT")

    const passDeps: DraftAcceptDryRunDeps = {
      assertLease: vi.fn(async (_pp, input) => ({
        ok: true as const,
        leaseEnforced: false,
        resource: input.resource,
      })),
    }
    const okReport = await runDraftAcceptDryRun(
      "/proj-single",
      [draft],
      {
        force: true,
        commitStagedSnapshot: true,
        expectedSha256: realSha,
      },
      new Map(),
      passDeps,
    )
    expect(okReport.readyToCommit).toBe(true)
    expect(okReport.chapters[0]?.snapshotSanityOk).toBeNull()
    expect(okReport.warnings.map((w) => w.code)).toContain("STAGED_SNAPSHOT_MISSING")
  })

  it("launchAsyncDraftAcceptJob 立即返回 jobId 并在后台按步执行并持久化至 .novel/draft-accept-jobs.json", async () => {
    const projectPath = "/proj-async-full"
    const { files, io, drainTasks } = makeInMemoryIo()
    const stepOrder: string[] = []
    const staged = new Map([[10, makeStaged(10, { summary: "第十章完结小高潮。" })]])
    const snapTask = buildPendingSnapshotTask({
      chapterNumber: 10,
      formalChapterPath: `${projectPath}/wiki/chapters/第10章.md`,
      willCommitSnapshot: true,
      stagedByChapter: staged,
    })

    const created = await launchAsyncDraftAcceptJob({
      projectPath,
      totalRequested: 1,
      batch: {
        acceptedCount: 1,
        failedCount: 0,
        results: [{ ok: true, draftId: "d10", chapterNumber: 10 }],
      },
      pendingSnapshots: snapTask ? [snapTask] : [],
      options: { commitStagedSnapshot: true, archiveStale: true, createBackup: false },
      callbacks: {
        commitSingleSnapshot: vi.fn(async () => {
          stepOrder.push("commit_snapshots")
          return { ok: true, chapterNumber: 10 }
        }),
        archiveStaleDrafts: vi.fn(async () => {
          stepOrder.push("archive_stale_drafts")
          return { archivedIds: ["old-1"] }
        }),
        pruneOrphanSnapshots: vi.fn(async () => {
          stepOrder.push("prune_orphan_snapshots")
          return { cleanedChapters: [9] }
        }),
        syncLivingDocs: vi.fn(async () => {
          stepOrder.push("sync_living_docs")
          return { logUpdatedCount: 1, overviewUpdated: true }
        }),
        maybeRunMilestoneAutoBackup: vi.fn(async () => {
          stepOrder.push("milestone_backup")
          return true
        }),
      },
      io,
    })

    expect(created.async).toBe(true)
    expect(created.status).toBe("queued")
    expect(created.jobId).toMatch(/^accept-job-/)
    expect(files.has(`${projectPath}/.novel/draft-accept-jobs.json`)).toBe(true)

    await drainTasks()

    expect(stepOrder).toEqual([
      "commit_snapshots",
      "archive_stale_drafts",
      "prune_orphan_snapshots",
      "sync_living_docs",
      "milestone_backup",
    ])

    const queried = await getDraftAcceptJobStatus(projectPath, created.jobId, false, io)
    expect(queried.job?.status).toBe("completed")
    expect(queried.job?.snapshotCommittedCount).toBe(1)
    expect(queried.job?.steps.every((s) => s.status === "completed")).toBe(true)

    const listed = await getDraftAcceptJobStatus(projectPath, undefined, false, io)
    expect(listed.total).toBe(1)
    expect(listed.jobs?.[0]?.jobId).toBe(created.jobId)
  })

  it("支持 partial/failed Job 的断点续传（resume=true）且已成功步骤跳过不重复执行", async () => {
    const projectPath = "/proj-async-resume"
    const { io, drainTasks } = makeInMemoryIo()
    let shouldFailSync = true
    const commitSpy = vi.fn(async () => ({ ok: true, chapterNumber: 3 }))
    const pruneSpy = vi.fn(async () => ({ cleanedChapters: [] as number[] }))
    const syncSpy = vi.fn(async () => {
      if (shouldFailSync) throw new Error("disk busy during living docs sync")
      return { logUpdatedCount: 1, overviewUpdated: true }
    })

    const created = await launchAsyncDraftAcceptJob({
      projectPath,
      totalRequested: 1,
      batch: {
        acceptedCount: 1,
        failedCount: 0,
        results: [{ ok: true, draftId: "d3", chapterNumber: 3 }],
      },
      pendingSnapshots: [
        {
          chapterNumber: 3,
          formalChapterPath: `${projectPath}/wiki/chapters/第3章.md`,
          rawSnapshotJson: '{"chapterNumber":3,"summary":"第三章摘要"}',
          fromStagingFile: true,
        },
      ],
      options: { commitStagedSnapshot: true, archiveStale: false, createBackup: false },
      callbacks: {
        commitSingleSnapshot: commitSpy,
        archiveStaleDrafts: async () => null,
        pruneOrphanSnapshots: pruneSpy,
        syncLivingDocs: syncSpy,
        maybeRunMilestoneAutoBackup: async () => false,
      },
      io,
    })

    await drainTasks()
    const failedState = await getDraftAcceptJobStatus(projectPath, created.jobId, false, io)
    expect(failedState.job?.status).toBe("partial")
    expect(failedState.job?.error).toContain("sync_living_docs")
    expect(commitSpy).toHaveBeenCalledTimes(1)
    expect(pruneSpy).toHaveBeenCalledTimes(1)
    expect(syncSpy).toHaveBeenCalledTimes(1)

    shouldFailSync = false
    const resumed = await getDraftAcceptJobStatus(projectPath, created.jobId, true, io)
    expect(resumed.resumed).toBe(true)
    expect(resumed.remainingSteps).toEqual(["sync_living_docs"])

    await drainTasks()
    const afterResume = await getDraftAcceptJobStatus(projectPath, created.jobId, false, io)
    expect(afterResume.job?.status).toBe("completed")
    expect(commitSpy).toHaveBeenCalledTimes(1)
    expect(pruneSpy).toHaveBeenCalledTimes(1)
    expect(syncSpy).toHaveBeenCalledTimes(2)
  })

  it("重启后从磁盘冷读取 partial Job 并配合注入 stepRunners 断点续传，同时拒绝未知 jobId", async () => {
    const projectPath = "/proj-cold-disk-resume"
    const { files, io, drainTasks } = makeInMemoryIo()
    const persistedJobId = "accept-job-cold-disk-1"
    files.set(
      `${projectPath}/.novel/draft-accept-jobs.json`,
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: "2026-12-31T09:00:00.000Z",
        jobs: [
          {
            jobId: persistedJobId,
            projectPath,
            status: "partial",
            createdAt: "2026-12-31T09:00:00.000Z",
            updatedAt: "2026-12-31T09:00:10.000Z",
            acceptedCount: 1,
            failedCount: 0,
            totalRequested: 1,
            acceptedChapters: [2],
            results: [{ ok: true, chapterNumber: 2 }],
            snapshotCommittedCount: 1,
            options: { commitStagedSnapshot: true, archiveStale: false, createBackup: false },
            pendingSnapshots: [],
            steps: [
              { name: "commit_snapshots", status: "completed" },
              { name: "archive_stale_drafts", status: "skipped" },
              { name: "prune_orphan_snapshots", status: "completed" },
              { name: "sync_living_docs", status: "failed", error: "transient io failure" },
              { name: "milestone_backup", status: "skipped" },
            ],
            error: "sync_living_docs: transient io failure",
          },
        ],
      }),
    )

    const syncRunner = vi.fn(async () => ({ logUpdatedCount: 1, overviewUpdated: true }))
    const resumed = await getDraftAcceptJobStatus(projectPath, persistedJobId, true, {
      ...io,
      stepRunners: { syncLivingDocs: syncRunner },
    })
    expect(resumed.resumed).toBe(true)
    expect(resumed.remainingSteps).toEqual(["sync_living_docs"])

    await drainTasks()
    const done = await getDraftAcceptJobStatus(projectPath, persistedJobId, false, io)
    expect(done.job?.status).toBe("completed")
    expect(syncRunner).toHaveBeenCalledTimes(1)

    await expect(
      getDraftAcceptJobStatus(projectPath, "missing-job-id", false, io),
    ).rejects.toThrow("JOB_NOT_FOUND")
  })
})
