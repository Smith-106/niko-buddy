// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ChapterDraft } from "@/lib/novel/control-plane"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
import type { NovelConfig } from "@/types/app-config"

const mockedFsAndPort = vi.hoisted(() => ({
  readFile: vi.fn(),
  getState: vi.fn(),
  readChapterDraftById: vi.fn(),
  resolveChapterDraftAdoptionTarget: vi.fn(),
  acceptChapterDraftWithLifecycle: vi.fn(),
  runMechanicalGateForMcp: vi.fn(),
  recordFormalCommitGuard: vi.fn(),
  listStagedSnapshots: vi.fn(),
  removeStagedSnapshot: vi.fn(),
  acceptDraftAndIngest: vi.fn(),
  prepareInteractiveChapterSnapshot: vi.fn(),
  commitInteractiveChapterSnapshot: vi.fn(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: (...args: unknown[]) => mockedFsAndPort.readFile(...args),
  }
})

vi.mock("@/lib/novel/host-port", () => ({
  getWikiStorePort: () => ({
    getState: () => mockedFsAndPort.getState(),
  }),
}))

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    readChapterDraftById: (...args: unknown[]) => mockedFsAndPort.readChapterDraftById(...args),
    resolveChapterDraftAdoptionTarget: (...args: unknown[]) =>
      mockedFsAndPort.resolveChapterDraftAdoptionTarget(...args),
    acceptChapterDraftWithLifecycle: (...args: unknown[]) =>
      mockedFsAndPort.acceptChapterDraftWithLifecycle(...args),
  }
})

vi.mock("./mechanical-gate", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./mechanical-gate")>()
  return {
    ...actual,
    runMechanicalGateForMcp: (...args: unknown[]) => mockedFsAndPort.runMechanicalGateForMcp(...args),
  }
})

vi.mock("@/commands/mcp-server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/mcp-server")>()
  return {
    ...actual,
    recordFormalCommitGuard: (...args: unknown[]) => mockedFsAndPort.recordFormalCommitGuard(...args),
  }
})

vi.mock("./snapshot-staging-tool", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./snapshot-staging-tool")>()
  return {
    ...actual,
    listStagedSnapshots: (...args: unknown[]) => mockedFsAndPort.listStagedSnapshots(...args),
    removeStagedSnapshot: (...args: unknown[]) => mockedFsAndPort.removeStagedSnapshot(...args),
  }
})

vi.mock("@/lib/novel/pipeline", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/pipeline")>()
  return {
    ...actual,
    acceptDraftAndIngest: (...args: unknown[]) => mockedFsAndPort.acceptDraftAndIngest(...args),
  }
})

vi.mock("@/lib/novel/memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/memory")>()
  return {
    ...actual,
    prepareInteractiveChapterSnapshot: (...args: unknown[]) =>
      mockedFsAndPort.prepareInteractiveChapterSnapshot(...args),
    commitInteractiveChapterSnapshot: (...args: unknown[]) =>
      mockedFsAndPort.commitInteractiveChapterSnapshot(...args),
  }
})

import { maybeAutoCommitVerifiedDraft } from "./verified-auto-commit"

function makeDraft(overrides?: Partial<ChapterDraft>): ChapterDraft {
  return {
    id: "d-1",
    chapterName: "第1章 开局",
    content: "第一章正文内容足够清晰。",
    status: "draft",
    createdAt: 1000,
    ...overrides,
  } as ChapterDraft
}

function makePassInput(sha: string) {
  return {
    projectPath: "/book/demo",
    draftId: "d-1",
    chapterName: "第1章 开局",
    chapterNumber: 1,
    expectedSha256: sha,
    bodySha256: sha,
    callerProfile: "reviewer",
    overallVerdict: "pass",
    gates: {
      consistency: { status: "pass" },
      anti_ai: { status: "pass" },
      quality: { status: "pass" },
    },
    draftStatusAfter: "ready",
    partial: false,
  }
}

describe("verified-auto-commit", () => {
  beforeEach(() => {
    mockedFsAndPort.readFile.mockReset()
    mockedFsAndPort.readFile.mockRejectedValue(new Error("ENOENT: no such file or directory"))
    mockedFsAndPort.getState.mockReset()
  })

  it("fails closed when opt-in is disabled, caller is not reviewer, or sha mismatches", async () => {
    const base = makePassInput("abc")
    const disabled = await maybeAutoCommitVerifiedDraft(base, {
      readProjectNovelConfig: async () => ({ autoIngestOnSave: false }) as NovelConfig,
    })
    expect(disabled).toEqual({
      attempted: false,
      committed: false,
      reason: "project_opt_in_disabled",
    })
    const enabledDeps = {
      readProjectNovelConfig: async () =>
        ({ autoIngestOnSave: false, verifiedAutoAcceptEnabled: true }) as NovelConfig,
    }
    expect(
      await maybeAutoCommitVerifiedDraft({ ...base, callerProfile: "writer-sub" }, enabledDeps),
    ).toEqual({ attempted: false, committed: false, reason: "caller_not_independent_reviewer" })
    expect(
      await maybeAutoCommitVerifiedDraft({ ...base, bodySha256: "xyz" }, enabledDeps),
    ).toEqual({ attempted: false, committed: false, reason: "sha256_mismatch" })
    expect(
      await maybeAutoCommitVerifiedDraft({ ...base, partial: true }, enabledDeps),
    ).toEqual({ attempted: false, committed: false, reason: "draft_is_partial" })
  })

  it("aborts when mechanical gate has P0/P1 errors or guard fails", async () => {
    const draft = makeDraft()
    const sha = await computeCheckpointDigest(draft.content)
    const baseDeps = {
      readProjectNovelConfig: async () =>
        ({ autoIngestOnSave: true, verifiedAutoAcceptEnabled: true }) as NovelConfig,
      readDraft: async () => draft,
    }

    const mechFail = await maybeAutoCommitVerifiedDraft(makePassInput(sha), {
      ...baseDeps,
      runMechanicalGateFull: async () =>
        ({ summary: { p0ErrorCount: 1, p1ErrorCount: 0 } }) as never,
    })
    expect(mechFail.committed).toBe(false)
    expect(mechFail.reason).toContain("mechanical_gate_failed")

    const guardFail = await maybeAutoCommitVerifiedDraft(makePassInput(sha), {
      ...baseDeps,
      runMechanicalGateFull: async () =>
        ({ summary: { p0ErrorCount: 0, p1ErrorCount: 0 } }) as never,
      resolveAdoptionTarget: async () => "/book/demo/wiki/chapters/001-开局.md",
      recordGuard: async () => {
        throw new Error("audit write failed")
      },
    })
    expect(guardFail.committed).toBe(false)
    expect(guardFail.reason).toContain("guard_failed")
  })

  it("commits draft with guard, suppresses autoIngest when staged snapshot exists, and commits snapshot", async () => {
    const draft = makeDraft()
    const sha = await computeCheckpointDigest(draft.content)
    let capturedAutoIngest: boolean | undefined
    const acceptChapterDraft = vi.fn().mockResolvedValue({ formalChapterPath: "/book/demo/wiki/chapters/001-开局.md" })
    const commitInteractiveSnapshot = vi.fn().mockResolvedValue({})
    const removeStagedSnapshot = vi.fn().mockResolvedValue(undefined)
    const bumpDataVersion = vi.fn()

    const outcome = await maybeAutoCommitVerifiedDraft(makePassInput(sha), {
      readProjectNovelConfig: async () =>
        ({ autoIngestOnSave: true, verifiedAutoAcceptEnabled: true }) as NovelConfig,
      readDraft: async () => draft,
      runMechanicalGateFull: async () =>
        ({ summary: { p0ErrorCount: 0, p1ErrorCount: 0 } }) as never,
      resolveAdoptionTarget: async () => "/book/demo/wiki/chapters/001-开局.md",
      recordGuard: async () => ({
        fileSnapshotId: "fs-1",
        timelineSnapshotId: "ts-1",
        copiedStateFiles: [],
        auditRecorded: true,
      }),
      listStagedSnapshots: async () => [
        {
          chapterNumber: 1,
          rawSnapshotJson: JSON.stringify({ chapterNumber: 1, summary: "林墨初入青云宗外门，完成入门考核。" }),
          summaryPreview: "林墨初入青云宗外门，完成入门考核。",
          stagedAt: "2026-12-27T00:00:00Z",
          fileName: "ch-1.json",
        } as never,
      ],
      getConfigs: () => ({
        novelConfig: { autoIngestOnSave: true } as NovelConfig,
        llmConfig: { provider: "openai", apiKey: "", baseUrl: "", model: "" } as never,
        novelMode: true,
      }),
      acceptChapterDraft,
      acceptDraftAndIngest: async (args) => {
        capturedAutoIngest = args.novelConfig.autoIngestOnSave
        await args.accept(args.formalChapterPath)
        return { formalChapterPath: args.formalChapterPath, ingest: "skipped-config" } as never
      },
      prepareInteractiveSnapshot: async () => ({ ok: true, prepared: { chapterNumber: 1 } }) as never,
      commitInteractiveSnapshot,
      removeStagedSnapshot,
      bumpDataVersion,
    })

    expect(outcome.committed).toBe(true)
    expect(outcome.stagedSnapshotCommitted).toBe(true)
    expect(outcome.timelineSnapshotId).toBe("ts-1")
    expect(capturedAutoIngest).toBe(false)
    expect(acceptChapterDraft).toHaveBeenCalledWith(expect.objectContaining({ confirmed: true, force: true }))
    expect(commitInteractiveSnapshot).toHaveBeenCalledTimes(1)
    expect(removeStagedSnapshot).toHaveBeenCalledWith("/book/demo", 1)
    expect(bumpDataVersion).toHaveBeenCalledTimes(1)
  })

  it("covers gate/status rejections, draft unavailability, sha drift, and staged snapshot failure fallback", async () => {
    const draft = makeDraft()
    const sha = await computeCheckpointDigest(draft.content)
    const enabledCfg = async () =>
      ({ autoIngestOnSave: false, verifiedAutoAcceptEnabled: true }) as NovelConfig

    expect(
      (await maybeAutoCommitVerifiedDraft({ ...makePassInput(sha), draftStatusAfter: "pending" }, {
        readProjectNovelConfig: enabledCfg,
      })).reason,
    ).toBe("draft_status_not_ready:pending")
    expect(
      (await maybeAutoCommitVerifiedDraft({ ...makePassInput(sha), draftStatusAfter: null }, {
        readProjectNovelConfig: enabledCfg,
      })).reason,
    ).toBe("draft_status_not_ready:null")
    expect(
      (await maybeAutoCommitVerifiedDraft({ ...makePassInput(sha), overallVerdict: "fail" }, {
        readProjectNovelConfig: enabledCfg,
      })).reason,
    ).toBe("review_gates_not_all_pass")
    expect(
      (await maybeAutoCommitVerifiedDraft(
        {
          ...makePassInput(sha),
          gates: {
            consistency: { status: "fail" },
            anti_ai: { status: "pass" },
            quality: { status: "pass" },
          },
        },
        { readProjectNovelConfig: enabledCfg },
      )).reason,
    ).toBe("review_gates_not_all_pass")
    expect(
      (await maybeAutoCommitVerifiedDraft(
        {
          ...makePassInput(sha),
          gates: {
            consistency: { status: "pass" },
            anti_ai: { status: "fail" },
            quality: { status: "pass" },
          },
        },
        { readProjectNovelConfig: enabledCfg },
      )).reason,
    ).toBe("review_gates_not_all_pass")
    expect(
      (await maybeAutoCommitVerifiedDraft(
        {
          ...makePassInput(sha),
          gates: {
            consistency: { status: "pass" },
            anti_ai: { status: "pass" },
            quality: { status: "fail" },
          },
        },
        { readProjectNovelConfig: enabledCfg },
      )).reason,
    ).toBe("review_gates_not_all_pass")
    expect(
      (await maybeAutoCommitVerifiedDraft({ ...makePassInput(sha), expectedSha256: "" }, {
        readProjectNovelConfig: enabledCfg,
      })).reason,
    ).toBe("sha256_mismatch")
    expect(
      (await maybeAutoCommitVerifiedDraft(makePassInput(sha), {
        readProjectNovelConfig: enabledCfg,
        readDraft: async () => null,
      })).reason,
    ).toBe("draft_unavailable_or_not_pending")
    expect(
      (await maybeAutoCommitVerifiedDraft(makePassInput(sha), {
        readProjectNovelConfig: enabledCfg,
        readDraft: async () => makeDraft({ status: "saved" }),
      })).reason,
    ).toBe("draft_unavailable_or_not_pending")
    expect(
      (await maybeAutoCommitVerifiedDraft(makePassInput(sha), {
        readProjectNovelConfig: enabledCfg,
        readDraft: async () => makeDraft({ partial: true }),
      })).reason,
    ).toBe("draft_unavailable_or_not_pending")
    expect(
      (await maybeAutoCommitVerifiedDraft(makePassInput("different"), {
        readProjectNovelConfig: enabledCfg,
        readDraft: async () => draft,
      })).reason,
    ).toBe("sha256_drift_before_commit")

    // 无 chapterNumber + 暂存快照提交抛错时记录 warn 且主提交仍成功
    const noChOutcome = await maybeAutoCommitVerifiedDraft(
      { ...makePassInput(sha), chapterNumber: null },
      {
        readProjectNovelConfig: enabledCfg,
        readDraft: async () => draft,
        runMechanicalGateFull: async () =>
          ({ summary: { p0ErrorCount: 0, p1ErrorCount: 0 } }) as never,
        resolveAdoptionTarget: async () => "/book/demo/wiki/chapters/001.md",
        recordGuard: async () => ({
          fileSnapshotId: null,
          timelineSnapshotId: "ts-2",
          copiedStateFiles: [],
          auditRecorded: true,
        }),
        listStagedSnapshots: async () => [
          {
            chapterNumber: 1,
            rawSnapshotJson: JSON.stringify({ chapterNumber: 1, summary: "第一章开局剧情正常推进。" }),
          } as never,
        ],
        getConfigs: () => ({
          novelConfig: { autoIngestOnSave: false } as NovelConfig,
          llmConfig: { provider: "openai", apiKey: "", baseUrl: "", model: "" } as never,
        }),
        acceptChapterDraft: vi.fn().mockResolvedValue({}),
        acceptDraftAndIngest: async () => ({ formalChapterPath: "/book/demo/wiki/chapters/001.md", ingest: "ok" }) as never,
        prepareInteractiveSnapshot: async () => ({ ok: true, prepared: {} }) as never,
        commitInteractiveSnapshot: async () => {
          throw new Error("snapshot write fail")
        },
      },
    )
    expect(noChOutcome.committed).toBe(true)
    expect(noChOutcome.stagedSnapshotCommitted).toBe(false)

    // 暂存快照 prepare 失败分支
    const prepFailOutcome = await maybeAutoCommitVerifiedDraft(makePassInput(sha), {
      readProjectNovelConfig: enabledCfg,
      readDraft: async () => draft,
      runMechanicalGateFull: async () =>
        ({ summary: { p0ErrorCount: 0, p1ErrorCount: 0 } }) as never,
      resolveAdoptionTarget: async () => "/book/demo/wiki/chapters/001.md",
      recordGuard: async () => ({
        fileSnapshotId: "fs-3",
        timelineSnapshotId: "ts-3",
        copiedStateFiles: [],
        auditRecorded: true,
      }),
      listStagedSnapshots: async () => [
        {
          chapterNumber: 1,
          rawSnapshotJson: JSON.stringify({ chapterNumber: 1, summary: "第一章开局剧情正常推进。" }),
        } as never,
      ],
      getConfigs: () => ({
        novelConfig: { autoIngestOnSave: false } as NovelConfig,
        llmConfig: { provider: "openai", apiKey: "", baseUrl: "", model: "" } as never,
      }),
      acceptChapterDraft: vi.fn().mockResolvedValue({}),
      acceptDraftAndIngest: async () => ({ formalChapterPath: "/book/demo/wiki/chapters/001.md", ingest: "ok" }) as never,
      prepareInteractiveSnapshot: async () => ({ ok: false, error: "bad" }) as never,
    })
    expect(prepFailOutcome.committed).toBe(true)
    expect(prepFailOutcome.stagedSnapshotCommitted).toBe(false)
  })

  it("covers defaultReadProjectNovelConfig, defaultGetConfigs, p1 error rejection, and no matched staged snapshot", async () => {
    const draft = makeDraft()
    const sha = await computeCheckpointDigest(draft.content)

    // 1. 磁盘配置文件合法且开启 verifiedAutoAcceptEnabled -> 走默认 getConfigs 与无匹配暂存快照分支
    mockedFsAndPort.readFile.mockResolvedValueOnce(
      JSON.stringify({ autoIngestOnSave: false, verifiedAutoAcceptEnabled: true }),
    )
    mockedFsAndPort.getState.mockReturnValue({
      project: { path: "/book/demo" },
      novelConfig: { autoIngestOnSave: false, verifiedAutoAcceptEnabled: true },
      llmConfig: { provider: "openai", apiKey: "", baseUrl: "", model: "" },
      novelMode: true,
    })
    const diskOk = await maybeAutoCommitVerifiedDraft(makePassInput(sha), {
      readDraft: async () => draft,
      runMechanicalGateFull: async () => ({ summary: { p0ErrorCount: 0, p1ErrorCount: 0 } }) as never,
      resolveAdoptionTarget: async () => "/book/demo/wiki/chapters/001.md",
      recordGuard: async () => ({
        fileSnapshotId: "fs-d",
        timelineSnapshotId: "ts-d",
        copiedStateFiles: [],
        auditRecorded: true,
      }),
      listStagedSnapshots: async () => [],
      acceptChapterDraft: vi.fn().mockResolvedValue({}),
      acceptDraftAndIngest: async () => ({ formalChapterPath: "/book/demo/wiki/chapters/001.md", ingest: "ok" }) as never,
    })
    expect(diskOk.committed).toBe(true)
    expect(diskOk.stagedSnapshotCommitted).toBe(false)

    // 2. 磁盘配置返回非对象 JSON，且内存项目匹配 -> 回退内存配置并拦截 P1 错误
    mockedFsAndPort.readFile.mockResolvedValueOnce("[]")
    const p1Reject = await maybeAutoCommitVerifiedDraft(makePassInput(sha), {
      readDraft: async () => draft,
      runMechanicalGateFull: async () => ({ summary: { p0ErrorCount: 0, p1ErrorCount: 1 } }) as never,
    })
    expect(p1Reject.committed).toBe(false)
    expect(p1Reject.reason).toBe("mechanical_gate_failed:p0=0,p1=1")

    // 3. 磁盘配置读取抛错且活跃项目路径不匹配 -> 返回 null（fail-closed 关闭）
    mockedFsAndPort.readFile.mockRejectedValueOnce(new Error("ENOENT"))
    mockedFsAndPort.getState.mockReturnValue({
      project: { path: "/book/other" },
      novelConfig: { autoIngestOnSave: false, verifiedAutoAcceptEnabled: true },
    })
    const crossProj = await maybeAutoCommitVerifiedDraft(makePassInput(sha), {})
    expect(crossProj).toEqual({
      attempted: false,
      committed: false,
      reason: "project_opt_in_disabled",
    })

    // 3b. 磁盘配置读取抛错且活跃项目路径匹配但缺失 novelConfig -> state?.novelConfig ?? null
    mockedFsAndPort.readFile.mockRejectedValueOnce(new Error("ENOENT"))
    mockedFsAndPort.getState.mockReturnValue({
      project: { path: "/book/demo" },
    })
    const missingCfg = await maybeAutoCommitVerifiedDraft(makePassInput(sha), {})
    expect(missingCfg).toEqual({
      attempted: false,
      committed: false,
      reason: "project_opt_in_disabled",
    })

    // 4. 无章号草稿（chapterNumber 解析为 0）+ 默认 getConfigs 空字段回退分支
    const noNumDraft = makeDraft({ chapterName: "番外" })
    const noNumSha = await computeCheckpointDigest(noNumDraft.content)
    mockedFsAndPort.readFile.mockResolvedValueOnce(
      JSON.stringify({ verifiedAutoAcceptEnabled: true }),
    )
    mockedFsAndPort.getState.mockReturnValue({})
    const noNumRes = await maybeAutoCommitVerifiedDraft(
      { ...makePassInput(noNumSha), chapterName: "番外", chapterNumber: null },
      {
        readDraft: async () => noNumDraft,
        runMechanicalGateFull: async () => ({ summary: { p0ErrorCount: 0, p1ErrorCount: 0 } }) as never,
        resolveAdoptionTarget: async () => "/book/demo/wiki/chapters/extra.md",
        recordGuard: async () => ({
          fileSnapshotId: "fs-e",
          timelineSnapshotId: "ts-e",
          copiedStateFiles: [],
          auditRecorded: true,
        }),
        acceptChapterDraft: vi.fn().mockResolvedValue({}),
        acceptDraftAndIngest: async () => ({ formalChapterPath: "/book/demo/wiki/chapters/extra.md", ingest: "ok" }) as never,
      },
    )
    expect(noNumRes.committed).toBe(true)
    expect(noNumRes.stagedSnapshotCommitted).toBe(false)
  })

  it("uses all default dependency fallbacks when deps are omitted", async () => {
    const draft = makeDraft()
    const sha = await computeCheckpointDigest(draft.content)
    mockedFsAndPort.readFile.mockResolvedValueOnce(
      JSON.stringify({ autoIngestOnSave: false, verifiedAutoAcceptEnabled: true }),
    )
    mockedFsAndPort.getState.mockReturnValue({
      project: { path: "/book/demo" },
      novelConfig: { autoIngestOnSave: false, verifiedAutoAcceptEnabled: true },
      llmConfig: { provider: "openai", apiKey: "", baseUrl: "", model: "" },
    })
    mockedFsAndPort.readChapterDraftById.mockResolvedValueOnce(draft)
    mockedFsAndPort.runMechanicalGateForMcp.mockResolvedValueOnce({
      summary: { p0ErrorCount: 0, p1ErrorCount: 0 },
    })
    mockedFsAndPort.resolveChapterDraftAdoptionTarget.mockResolvedValueOnce(
      "/book/demo/wiki/chapters/001-开局.md",
    )
    mockedFsAndPort.recordFormalCommitGuard.mockResolvedValueOnce({
      fileSnapshotId: "fs-def",
      timelineSnapshotId: "ts-def",
      copiedStateFiles: [],
      auditRecorded: true,
    })
    mockedFsAndPort.listStagedSnapshots.mockResolvedValueOnce([
      {
        chapterNumber: 1,
        rawSnapshotJson: JSON.stringify({ chapterNumber: 1, summary: "默认依赖链路提交第1章有效快照。" }),
      },
    ])
    mockedFsAndPort.acceptChapterDraftWithLifecycle.mockResolvedValueOnce({})
    mockedFsAndPort.acceptDraftAndIngest.mockImplementationOnce(async (args) => {
      await args.accept(args.formalChapterPath)
      return { formalChapterPath: args.formalChapterPath, ingest: "skipped-config" }
    })
    mockedFsAndPort.prepareInteractiveChapterSnapshot.mockResolvedValueOnce({
      ok: true,
      prepared: { chapterNumber: 1 },
    })
    mockedFsAndPort.commitInteractiveChapterSnapshot.mockResolvedValueOnce({})
    mockedFsAndPort.removeStagedSnapshot.mockResolvedValueOnce(undefined)

    const outcome = await maybeAutoCommitVerifiedDraft(makePassInput(sha))
    expect(outcome.committed).toBe(true)
    expect(outcome.stagedSnapshotCommitted).toBe(true)
    expect(mockedFsAndPort.runMechanicalGateForMcp).toHaveBeenCalledTimes(1)
    expect(mockedFsAndPort.recordFormalCommitGuard).toHaveBeenCalledTimes(1)
    expect(mockedFsAndPort.acceptChapterDraftWithLifecycle).toHaveBeenCalledTimes(1)
    expect(mockedFsAndPort.prepareInteractiveChapterSnapshot).toHaveBeenCalledTimes(1)
    expect(mockedFsAndPort.commitInteractiveChapterSnapshot).toHaveBeenCalledTimes(1)
    expect(mockedFsAndPort.removeStagedSnapshot).toHaveBeenCalledTimes(1)

    // 覆盖 state 为 null 时 defaultReadProjectNovelConfig 返回 null，以及 relTarget 为空串分支
    mockedFsAndPort.readFile.mockRejectedValueOnce(new Error("ENOENT"))
    mockedFsAndPort.getState.mockReturnValueOnce(null)
    const nullState = await maybeAutoCommitVerifiedDraft(makePassInput(sha))
    expect(nullState.reason).toBe("project_opt_in_disabled")

    mockedFsAndPort.readFile.mockResolvedValueOnce(JSON.stringify({ verifiedAutoAcceptEnabled: true }))
    mockedFsAndPort.getState.mockReturnValue({
      project: { path: "/book/demo" },
      novelConfig: { autoIngestOnSave: false, verifiedAutoAcceptEnabled: true },
      llmConfig: { provider: "openai", apiKey: "", baseUrl: "", model: "" },
    })
    mockedFsAndPort.readChapterDraftById.mockResolvedValueOnce(draft)
    mockedFsAndPort.runMechanicalGateForMcp.mockResolvedValueOnce({
      summary: { p0ErrorCount: 0, p1ErrorCount: 0 },
    })
    mockedFsAndPort.resolveChapterDraftAdoptionTarget.mockResolvedValueOnce("/book/demo/")
    mockedFsAndPort.recordFormalCommitGuard.mockResolvedValueOnce({
      fileSnapshotId: null,
      timelineSnapshotId: "ts-empty",
      copiedStateFiles: [],
      auditRecorded: true,
    })
    mockedFsAndPort.listStagedSnapshots.mockResolvedValueOnce([])
    mockedFsAndPort.acceptDraftAndIngest.mockResolvedValueOnce({
      formalChapterPath: "/book/demo/",
      ingest: "skipped-config",
    })
    const emptyRel = await maybeAutoCommitVerifiedDraft(makePassInput(sha))
    expect(emptyRel.committed).toBe(true)
  })

  it("Issue #193.2: enforces all 4 formal commit guards (write lease, snapshot sanity, living docs sync, milestone backup)", async () => {
    const draft = makeDraft()
    const sha = await computeCheckpointDigest(draft.content)
    const enabledCfg = async () =>
      ({ autoIngestOnSave: false, verifiedAutoAcceptEnabled: true }) as NovelConfig

    // (a) Foreign write lease blocks auto-commit before guard/accept
    const recordGuard = vi.fn()
    const acceptChapterDraft = vi.fn()
    const leaseBlocked = await maybeAutoCommitVerifiedDraft(
      { ...makePassInput(sha), leaseHolder: "other-agent" },
      {
        readProjectNovelConfig: enabledCfg,
        readDraft: async () => draft,
        runMechanicalGateFull: async () => ({ summary: { p0ErrorCount: 0, p1ErrorCount: 0 } }) as never,
        assertLease: async (_pp, input) => ({
          ok: false,
          code: "LEASE_CONFLICT",
          resource: input.resource,
          activeLease: {
            resource: input.resource,
            holder: "writer-owner",
            etag: "etag-1",
            acquiredAt: 100,
            renewedAt: 100,
            expiresAt: Date.now() + 60_000,
            revision: 1,
          },
        }),
        recordGuard,
        acceptChapterDraft,
      },
    )
    expect(leaseBlocked.committed).toBe(false)
    expect(leaseBlocked.reason).toContain("lease_conflict:chapter:1:writer-owner")
    expect(recordGuard).not.toHaveBeenCalled()
    expect(acceptChapterDraft).not.toHaveBeenCalled()

    // (b) Insane staged snapshot (chapterNumber mismatch / placeholder) is blocked by validateChapterSnapshotSanity
    const prepareInteractiveSnapshot = vi.fn()
    const commitInteractiveSnapshot = vi.fn()
    const syncLivingDocs = vi.fn().mockResolvedValue({ logUpdatedCount: 1, overviewUpdated: true })
    const runMilestoneAutoBackup = vi.fn().mockResolvedValue(true)
    const insaneSnapOutcome = await maybeAutoCommitVerifiedDraft(
      { ...makePassInput(sha), leaseHolder: "writer-owner", leaseEtag: "etag-1" },
      {
        readProjectNovelConfig: enabledCfg,
        readDraft: async () => draft,
        runMechanicalGateFull: async () => ({ summary: { p0ErrorCount: 0, p1ErrorCount: 0 } }) as never,
        assertLease: async (_pp, input) => ({
          ok: true,
          leaseEnforced: true,
          resource: input.resource,
        }),
        resolveAdoptionTarget: async () => "/book/demo/wiki/chapters/001-开局.md",
        recordGuard: async () => ({
          fileSnapshotId: "fs-193",
          timelineSnapshotId: "ts-193",
          copiedStateFiles: [],
          auditRecorded: true,
        }),
        listStagedSnapshots: async () => [
          {
            chapterNumber: 1,
            rawSnapshotJson: JSON.stringify({ chapterNumber: 99, summary: "TODO" }),
          } as never,
        ],
        loadSnapshotSanityOptions: async () => ({}),
        getConfigs: () => ({
          novelConfig: { autoIngestOnSave: false } as NovelConfig,
          llmConfig: { provider: "openai", apiKey: "", baseUrl: "", model: "" } as never,
        }),
        acceptChapterDraft: vi.fn().mockResolvedValue({}),
        acceptDraftAndIngest: async () =>
          ({ formalChapterPath: "/book/demo/wiki/chapters/001-开局.md", ingest: "ok" }) as never,
        prepareInteractiveSnapshot,
        commitInteractiveSnapshot,
        syncLivingDocs,
        runMilestoneAutoBackup,
      },
    )
    expect(insaneSnapOutcome.committed).toBe(true)
    expect(insaneSnapOutcome.stagedSnapshotCommitted).toBe(false)
    expect(insaneSnapOutcome.stagedSnapshotSanityBlocked).toContain("SNAPSHOT_SANITY_BLOCKED")
    expect(prepareInteractiveSnapshot).not.toHaveBeenCalled()
    expect(commitInteractiveSnapshot).not.toHaveBeenCalled()
    // (c) Living docs sync runs on formal commit success; (d) milestone backup skipped on chapter 1
    expect(syncLivingDocs).toHaveBeenCalledTimes(1)
    expect(insaneSnapOutcome.livingDocsUpdated).toEqual({ logUpdatedCount: 1, overviewUpdated: true })
    expect(runMilestoneAutoBackup).not.toHaveBeenCalled()
    expect(insaneSnapOutcome.milestoneBackupCreated).toBeUndefined()

    // (c)+(d) Milestone chapter 10 runs BOTH syncLivingDocs & runMilestoneAutoBackup; failures remain non-fatal
    const ch10Draft = makeDraft({ id: "d-10", chapterName: "第10章 里程碑" })
    const ch10Sha = await computeCheckpointDigest(ch10Draft.content)
    const milestoneSync = vi.fn().mockRejectedValue(new Error("living docs disk error"))
    const milestoneBackup = vi.fn().mockResolvedValue(true)
    const milestoneOk = await maybeAutoCommitVerifiedDraft(
      { ...makePassInput(ch10Sha), draftId: "d-10", chapterName: "第10章 里程碑", chapterNumber: 10 },
      {
        readProjectNovelConfig: enabledCfg,
        readDraft: async () => ch10Draft,
        runMechanicalGateFull: async () => ({ summary: { p0ErrorCount: 0, p1ErrorCount: 0 } }) as never,
        assertLease: async (_pp, input) => ({ ok: true, leaseEnforced: false, resource: input.resource }),
        resolveAdoptionTarget: async () => "/book/demo/wiki/chapters/010-里程碑.md",
        recordGuard: async () => ({
          fileSnapshotId: "fs-10",
          timelineSnapshotId: "ts-10",
          copiedStateFiles: [],
          auditRecorded: true,
        }),
        listStagedSnapshots: async () => [],
        getConfigs: () => ({
          novelConfig: { autoIngestOnSave: false } as NovelConfig,
          llmConfig: { provider: "openai", apiKey: "", baseUrl: "", model: "" } as never,
        }),
        acceptChapterDraft: vi.fn().mockResolvedValue({}),
        acceptDraftAndIngest: async () =>
          ({ formalChapterPath: "/book/demo/wiki/chapters/010-里程碑.md", ingest: "ok" }) as never,
        syncLivingDocs: milestoneSync,
        runMilestoneAutoBackup: milestoneBackup,
      },
    )
    expect(milestoneOk.committed).toBe(true)
    expect(milestoneSync).toHaveBeenCalledTimes(1)
    expect(milestoneOk.livingDocsUpdated).toBeUndefined()
    expect(milestoneBackup).toHaveBeenCalledWith("/book/demo", "verified-auto-accept-milestone-ch-10")
    expect(milestoneOk.milestoneBackupCreated).toBe(true)
  })
})
