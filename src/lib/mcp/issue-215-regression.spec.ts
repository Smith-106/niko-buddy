// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * Issue #215（第 2、3、4 项）回归单测：
 * - #215-2：`maybeRunMilestoneAutoBackup` 异步低优先级落盘，不阻塞 `draft.accept` 热路径，后台异常被捕获并 `logger.warn`；
 * - #215-3：`snapshot.stage_candidate` 与 `draft.accept` 写盘前双点前置 `validateChapterSnapshotSanity`，阻断时零落盘不改草稿状态，修正后可重试无 `DRAFT_ALREADY_SAVED` 死锁；
 * - #215-4：`draft.archive` 在 `listDraftsFn` 抛错时传 `activeDraftIds: undefined` 并返回 `listDraftsDegraded: true`，保留其他活跃草稿的状态与评审历史。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ChapterDraft } from "@/lib/novel/control-plane"
import type { NovelSessionStatus } from "@/lib/novel/novel-session-status"
import { reconcileArchivedDraftsInStatusWithUpdater } from "@/lib/novel/pipeline/novel-session-status-external"

const mockedRuntime = vi.hoisted(() => ({
  isTauri: vi.fn(() => false),
  invokeTyped: vi.fn(),
  warn: vi.fn(),
}))

vi.mock("@tauri-apps/api/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tauri-apps/api/core")>()
  return {
    ...actual,
    isTauri: () => mockedRuntime.isTauri(),
  }
})

vi.mock("@/lib/tauri-ipc-contracts.generated", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri-ipc-contracts.generated")>()
  return {
    ...actual,
    invokeTyped: (...args: unknown[]) => mockedRuntime.invokeTyped(...args),
  }
})

vi.mock("@/lib/utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/utils")>()
  return {
    ...actual,
    logger: {
      ...actual.logger,
      warn: (...args: unknown[]) => mockedRuntime.warn(...args),
    },
  }
})

import {
  maybeRunMilestoneAutoBackup,
  runDraftAccept,
  type FormalCommitDeps,
} from "./formal-commit-tools"
import { runDraftArchive } from "./governance-tools"
import { runSnapshotStageCandidate, type StagedSnapshotSummary } from "./snapshot-staging-tool"

function makeReadyDraft(chapterNumber: number, overrides: Partial<ChapterDraft> = {}): ChapterDraft {
  return {
    id: `draft_ch_${chapterNumber}`,
    chapterName: `第${chapterNumber}章 测试章.md`,
    content: `第${chapterNumber}章正式正文内容。`,
    createdAt: 1700000000000 + chapterNumber,
    status: "draft",
    revisionRound: 1,
    adoptionGate: { status: "passed" },
    ...overrides,
  }
}

function makeStagedSummary(chapterNumber: number, snapshot: Record<string, unknown>): StagedSnapshotSummary {
  return {
    chapterNumber,
    path: `/proj/.novel/staging/snapshots/ch-${chapterNumber}.json`,
    stagedAt: "2026-12-30T00:00:00.000Z",
    sha256: "c".repeat(64),
    summaryPreview: typeof snapshot.summary === "string" ? snapshot.summary : "",
    rawSnapshotJson: JSON.stringify(snapshot),
  }
}

function makeFormalDeps(overrides: Partial<FormalCommitDeps> = {}): FormalCommitDeps {
  return {
    listDrafts: vi.fn(async () => []),
    readDraft: vi.fn(async () => null),
    listChapters: vi.fn(async () => []),
    resolveAdoptionTarget: vi.fn(async (_pp, draft) => `/proj/QM/chapters/${draft.chapterName}`),
    assertLease: vi.fn(async (_pp, input) => ({
      ok: true as const,
      leaseEnforced: false,
      resource: input.resource,
    })),
    acceptChapterDraft: vi.fn(async () => ({}) as Awaited<ReturnType<FormalCommitDeps["acceptChapterDraft"]>>),
    acceptDraftAndIngest: vi.fn(async (input) => {
      await input.accept(input.formalChapterPath)
      return {
        formalChapterPath: input.formalChapterPath,
        ingest: { status: "skipped", reason: "autoIngestOnSave=false" },
      } as unknown as Awaited<ReturnType<FormalCommitDeps["acceptDraftAndIngest"]>>
    }),
    archiveStaleDrafts: vi.fn(async () => ({
      archivedIds: [],
      keptIds: [],
    }) as unknown as Awaited<ReturnType<FormalCommitDeps["archiveStaleDrafts"]>>),
    listStagedSnapshots: vi.fn(async () => []),
    removeStagedSnapshot: vi.fn(async () => {}),
    prepareInteractiveSnapshot: vi.fn(async (_pp, chapterPath, chapterNumber) => ({
      ok: true as const,
      prepared: {
        chapterNumber,
        readPath: chapterPath,
        snapshot: { chapterNumber, summary: "ok" },
      } as unknown as Extract<Awaited<ReturnType<FormalCommitDeps["prepareInteractiveSnapshot"]>>, { ok: true }>["prepared"],
    })),
    commitInteractiveSnapshot: vi.fn(async () => ({
      memoryStatus: "committed",
      ingestResult: { snapshot: { chapterNumber: 155 }, canonOutcome: { status: "ok", edgesWritten: 1 } },
    }) as unknown as Awaited<ReturnType<FormalCommitDeps["commitInteractiveSnapshot"]>>),
    getConfigs: vi.fn(() => ({
      novelConfig: { novelMode: true, autoIngestOnSave: false } as unknown as ReturnType<FormalCommitDeps["getConfigs"]>["novelConfig"],
      llmConfig: { provider: "openai", apiKey: "", baseUrl: "", model: "" } as unknown as ReturnType<FormalCommitDeps["getConfigs"]>["llmConfig"],
    })),
    bumpDataVersion: vi.fn(),
    createDirectory: vi.fn(async () => {}),
    writeFileAtomic: vi.fn(async () => {}),
    resolveEntityPath: vi.fn<FormalCommitDeps["resolveEntityPath"]>(
      async (pp, nameOrSlug) => `${pp}/QM/entities/${nameOrSlug}.md`,
    ),
    loadSnapshotSanityOptions: vi.fn(async () => ({})),
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mockedRuntime.isTauri.mockReturnValue(false)
})

afterEach(() => {
  vi.useRealTimers()
})

describe("Issue #215-2: milestone auto-backup runs asynchronously without blocking draft.accept", () => {
  it("schedules canon_auto_backup asynchronously with includeDrafts=false so draft.accept returns before backup settles", async () => {
    vi.useFakeTimers()
    mockedRuntime.isTauri.mockReturnValue(true)

    let resolveBackup!: (value: unknown) => void
    const pendingBackup = new Promise((resolve) => {
      resolveBackup = resolve
    })
    const backupCalls: unknown[][] = []
    mockedRuntime.invokeTyped.mockImplementation((cmd: unknown, args: unknown) => {
      if (cmd === "canon_auto_backup") {
        backupCalls.push([cmd, args])
        return pendingBackup
      }
      return Promise.reject(new Error(`mocked non-backup invoke skipped: ${String(cmd)}`))
    })

    const draft140 = makeReadyDraft(140)
    const deps = makeFormalDeps({
      readDraft: vi.fn(async () => draft140),
    })

    // 即使 canon_auto_backup 尚未 resolve，draft.accept 也应立即返回，不阻塞采纳热路径
    const result = await runDraftAccept("/proj", { draftId: draft140.id }, deps)
    expect(result.acceptedCount).toBe(1)
    expect(result.milestoneBackupCreated).toBe(true)
    expect(result.milestoneBackupScheduled).toBe(true)
    expect(backupCalls).toHaveLength(0)

    await vi.runOnlyPendingTimersAsync()
    expect(backupCalls).toHaveLength(1)
    expect(backupCalls[0]).toEqual([
      "canon_auto_backup",
      {
        request: {
          projectPath: "/proj",
          reason: "draft-accept-milestone-ch-140",
          includeDrafts: false,
        },
      },
    ])

    resolveBackup({ success: true })
    await Promise.resolve()
  })

  it("catches async rejection from canon_auto_backup and logs logger.warn without unhandledRejection", async () => {
    vi.useFakeTimers()
    mockedRuntime.isTauri.mockReturnValue(true)
    mockedRuntime.invokeTyped.mockRejectedValueOnce(new Error("disk full during zip"))

    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on("unhandledRejection", onUnhandled)
    try {
      const scheduled = await maybeRunMilestoneAutoBackup("/proj", "draft-accept-milestone-ch-150")
      expect(scheduled).toBe(true)
      await vi.runOnlyPendingTimersAsync()
      await Promise.resolve()
      await Promise.resolve()

      expect(unhandled).toEqual([])
      expect(mockedRuntime.warn).toHaveBeenCalledWith(
        "mcp:formal-commit",
        "milestone auto backup failed (non-fatal)",
        expect.objectContaining({
          reason: "draft-accept-milestone-ch-150",
          error: expect.stringContaining("disk full"),
        }),
      )
    } finally {
      process.off("unhandledRejection", onUnhandled)
    }
  })
})

describe("Issue #215-3: pre-write snapshot sanity check in snapshot.stage_candidate and draft.accept", () => {
  it("blocks insane snapshots in snapshot.stage_candidate with zero disk writes", async () => {
    const createDirectory = vi.fn(async () => {})
    const writeFileAtomic = vi.fn(async () => {})
    const fsDeps = {
      createDirectory,
      writeFileAtomic,
      listDirectory: vi.fn(async () => []),
      readFile: vi.fn(async () => ""),
      deleteFile: vi.fn(async () => {}),
      loadSnapshotSanityOptions: vi.fn(async () => ({
        knownLivingCharacters: ["林渊"],
        registeredEntities: ["林渊"],
      })),
    }

    // 1) 空摘要 / 占位符摘要拦截
    await expect(
      runSnapshotStageCandidate(
        "/proj",
        { chapterNumber: 155, snapshot: { summary: "TODO", characters: ["林渊"] } },
        fsDeps,
      ),
    ).rejects.toThrow("SNAPSHOT_SANITY_BLOCKED")

    // 2) 活人状态无佐证死亡词拦截
    await expect(
      runSnapshotStageCandidate(
        "/proj",
        {
          chapterNumber: 155,
          snapshot: {
            summary: "林渊激战突围。",
            characters: ["林渊"],
            characterStateChanges: ["林渊：身亡"],
          },
        },
        fsDeps,
      ),
    ).rejects.toThrow("LIVING_CHARACTER_DEATH_WORD_CONTAMINATION")

    // 3) 未注册实体拦截
    await expect(
      runSnapshotStageCandidate(
        "/proj",
        {
          chapterNumber: 155,
          snapshot: {
            summary: "未登记角色突兀出场。",
            characters: ["林渊", "未登记黑衣人"],
          },
        },
        fsDeps,
      ),
    ).rejects.toThrow("UNREGISTERED_ENTITY")

    // 4) snapshot 内部显式携带错误章号拦截
    await expect(
      runSnapshotStageCandidate(
        "/proj",
        {
          chapterNumber: 155,
          snapshot: {
            chapterNumber: 154,
            summary: "章号不匹配。",
            characters: ["林渊"],
          },
        },
        fsDeps,
      ),
    ).rejects.toThrow("CHAPTER_NUMBER_MISMATCH")

    expect(createDirectory).not.toHaveBeenCalled()
    expect(writeFileAtomic).not.toHaveBeenCalled()
  })

  it("blocks invalid staged or inline snapshot BEFORE draft.accept writes chapter or marks draft saved, eliminating DRAFT_ALREADY_SAVED deadlock", async () => {
    const draft155 = makeReadyDraft(155)
    let stagedSnapshot = makeStagedSummary(155, {
      chapterNumber: 155,
      summary: "第155章收官。",
      characters: ["林渊", "未登记黑衣人"],
    })

    const deps = makeFormalDeps({
      readDraft: vi.fn(async () => draft155),
      listStagedSnapshots: vi.fn(async () => [stagedSnapshot]),
      loadSnapshotSanityOptions: vi.fn(async () => ({
        knownLivingCharacters: ["林渊"],
        registeredEntities: ["林渊"],
      })),
      acceptChapterDraft: vi.fn(async () => {
        draft155.status = "saved"
        return {} as Awaited<ReturnType<FormalCommitDeps["acceptChapterDraft"]>>
      }),
    })

    // 1) 暂存快照不合法：前置拦截，零落盘、不调用 acceptDraftAndIngest / acceptChapterDraft、草稿保持 draft
    await expect(
      runDraftAccept("/proj", { draftId: draft155.id }, deps),
    ).rejects.toThrow("SNAPSHOT_SANITY_BLOCKED")
    expect(deps.resolveAdoptionTarget).not.toHaveBeenCalled()
    expect(deps.acceptDraftAndIngest).not.toHaveBeenCalled()
    expect(deps.acceptChapterDraft).not.toHaveBeenCalled()
    expect(deps.bumpDataVersion).not.toHaveBeenCalled()
    expect(draft155.status).toBe("draft")

    // 2) 内联快照不合法：同样前置零落盘拦截
    await expect(
      runDraftAccept(
        "/proj",
        {
          draftId: draft155.id,
          snapshot: {
            summary: "   ",
            characters: ["林渊"],
          },
        },
        deps,
      ),
    ).rejects.toThrow("SNAPSHOT_SANITY_BLOCKED")
    expect(deps.acceptDraftAndIngest).not.toHaveBeenCalled()
    expect(draft155.status).toBe("draft")

    // 3) 外部修正暂存快照后重调 draft.accept，顺利转正且无 DRAFT_ALREADY_SAVED 死锁
    stagedSnapshot = makeStagedSummary(155, {
      chapterNumber: 155,
      summary: "第155章收官，林渊完成突破。",
      characters: ["林渊"],
    })
    const okRes = await runDraftAccept("/proj", { draftId: draft155.id }, deps)
    expect(okRes.acceptedCount).toBe(1)
    expect(okRes.snapshotCommittedCount).toBe(1)
    expect(deps.acceptChapterDraft).toHaveBeenCalledTimes(1)
    expect(draft155.status).toBe("saved")
  })
})

describe("Issue #215-4: draft.archive preserves active drafts when listDraftsFn throws", () => {
  it("passes activeDraftIds=undefined, returns listDraftsDegraded=true, and preserves other active drafts and review histories", async () => {
    let statusState: NovelSessionStatus = {
      schema_version: 2,
      session_id: "sess-215-4",
      project_path: "/book",
      conversation_id: "conv-215-4",
      user_request: "archive test",
      status: "completed",
      active_step_index: 5,
      steps: [],
      created_at: "2026-12-27T00:00:00.000Z",
      updated_at: "2026-12-27T00:00:00.000Z",
      current_task: {
        chapter_number: 155,
        checkpoint_stage: "completed",
        status: "completed",
      },
      draft: {
        draft_id: "active-ch-155",
        file_path: "/book/.qm-drafts/active-ch-155.md",
        draft_status: "ready",
        checkpoint_stage: "after_review",
        updated_at: "2026-12-27T00:00:00.000Z",
      },
      decision_gates: {},
      evidence_refs: [],
      external_draft_states: {
        "stale-ch-150": {
          draft_id: "stale-ch-150",
          file_path: "/book/.qm-drafts/stale-ch-150.md",
          target_key: "ch-150",
          draft_status: "pending",
          decision_gates: {},
          updated_at: "2026-12-27T00:00:00.000Z",
        },
        "active-ch-155": {
          draft_id: "active-ch-155",
          file_path: "/book/.qm-drafts/active-ch-155.md",
          target_key: "ch-155",
          draft_status: "ready",
          decision_gates: {},
          updated_at: "2026-12-27T00:00:00.000Z",
        },
        "active-ch-156": {
          draft_id: "active-ch-156",
          file_path: "/book/.qm-drafts/active-ch-156.md",
          target_key: "ch-156",
          draft_status: "pending",
          decision_gates: {},
          updated_at: "2026-12-27T00:00:00.000Z",
        },
      },
      external_draft_review_history: {
        "ch-155": [
          {
            round: 1,
            draftId: "active-ch-155",
            overallScore: 9.2,
            verdict: "pass",
            updatedAt: "2026-12-27T00:00:00.000Z",
          },
        ],
        "ch-156": [
          {
            round: 1,
            draftId: "active-ch-156",
            overallScore: 8.6,
            verdict: "revise",
            updatedAt: "2026-12-27T00:00:00.000Z",
          },
        ],
      },
    } as unknown as NovelSessionStatus

    const reconcileSpy = vi.fn(async (input) => {
      return reconcileArchivedDraftsInStatusWithUpdater(input, async (_pp, mutator) => {
        const next = await mutator(statusState)
        if (next) statusState = next
        return next
      })
    })

    const res = await runDraftArchive(
      "/book",
      { draftId: "stale-ch-150" },
      {
        readDraft: vi.fn(async (_pp, id) =>
          id === "stale-ch-150"
            ? ({
                id: "stale-ch-150",
                chapterName: "第150章旧稿.md",
                content: "old",
                createdAt: 1,
                status: "draft" as const,
                adoptionGate: { status: "blocked" },
              } as never)
            : null,
        ),
        discardDraft: vi.fn(async () => ({}) as never),
        appendAuditLog: vi.fn(async () => "/book/.qm-drafts/archive-audit.jsonl"),
        listDrafts: vi.fn().mockRejectedValue(new Error("EBUSY: transient file lock")),
        reconcileStatus: reconcileSpy,
      },
    )

    expect(res.ok).toBe(true)
    expect(res.listDraftsDegraded).toBe(true)
    expect(res.remainingActiveDraftCount).toBeNull()
    expect(res.totalDraftCount).toBeNull()
    expect(reconcileSpy).toHaveBeenCalledWith({
      projectPath: "/book",
      archivedDraftIds: ["stale-ch-150"],
      activeDraftIds: undefined,
    })

    // 显式归档的 stale-ch-150 被移除，其他活跃草稿的状态与评审历史完整保留
    expect(statusState.external_draft_states?.["stale-ch-150"]).toBeUndefined()
    expect(statusState.external_draft_states?.["active-ch-155"]).toBeDefined()
    expect(statusState.external_draft_states?.["active-ch-156"]).toBeDefined()
    expect(statusState.external_draft_review_history?.["ch-155"]).toHaveLength(1)
    expect(statusState.external_draft_review_history?.["ch-156"]).toHaveLength(1)
  })
})
