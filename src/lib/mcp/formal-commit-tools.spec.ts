// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ChapterDraft } from "@/lib/novel/control-plane"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"

const mockedFormalDefaults = vi.hoisted(() => ({
  listChapterDrafts: vi.fn(),
  readChapterDraftById: vi.fn(),
  listScopeFiles: vi.fn(),
  resolveChapterDraftAdoptionTarget: vi.fn(),
  acceptChapterDraftWithLifecycle: vi.fn(),
  acceptDraftAndIngest: vi.fn(),
  archiveStaleChapterDrafts: vi.fn(),
  listStagedSnapshots: vi.fn(),
  removeStagedSnapshot: vi.fn(),
  prepareInteractiveChapterSnapshot: vi.fn(),
  commitInteractiveChapterSnapshot: vi.fn(),
  getState: vi.fn(),
  createDirectory: vi.fn(),
  writeFileAtomic: vi.fn(),
  resolveEntityPath: vi.fn(),
}))

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    listChapterDrafts: (...args: unknown[]) => mockedFormalDefaults.listChapterDrafts(...args),
    readChapterDraftById: (...args: unknown[]) => mockedFormalDefaults.readChapterDraftById(...args),
    resolveChapterDraftAdoptionTarget: (...args: unknown[]) =>
      mockedFormalDefaults.resolveChapterDraftAdoptionTarget(...args),
    acceptChapterDraftWithLifecycle: (...args: unknown[]) =>
      mockedFormalDefaults.acceptChapterDraftWithLifecycle(...args),
    archiveStaleChapterDrafts: (...args: unknown[]) =>
      mockedFormalDefaults.archiveStaleChapterDrafts(...args),
  }
})

vi.mock("@/lib/novel/tools", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/tools")>()
  return {
    ...actual,
    listScopeFiles: (...args: unknown[]) => mockedFormalDefaults.listScopeFiles(...args),
  }
})

vi.mock("@/lib/novel/host-port", () => ({
  getWikiStorePort: () => ({
    getState: () => mockedFormalDefaults.getState(),
  }),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    createDirectory: (...args: unknown[]) => mockedFormalDefaults.createDirectory(...args),
    writeFileAtomic: (...args: unknown[]) => mockedFormalDefaults.writeFileAtomic(...args),
  }
})

vi.mock("@/lib/novel/canon", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/canon")>()
  return {
    ...actual,
    resolveEntityPath: (...args: unknown[]) => mockedFormalDefaults.resolveEntityPath(...args),
  }
})

vi.mock("@/lib/novel/memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/memory")>()
  return {
    ...actual,
    prepareInteractiveChapterSnapshot: (...args: unknown[]) =>
      mockedFormalDefaults.prepareInteractiveChapterSnapshot(...args),
    commitInteractiveChapterSnapshot: (...args: unknown[]) =>
      mockedFormalDefaults.commitInteractiveChapterSnapshot(...args),
  }
})

vi.mock("@/lib/novel/pipeline", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/pipeline")>()
  return {
    ...actual,
    acceptDraftAndIngest: (...args: unknown[]) => mockedFormalDefaults.acceptDraftAndIngest(...args),
  }
})

vi.mock("./snapshot-staging-tool", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./snapshot-staging-tool")>()
  return {
    ...actual,
    listStagedSnapshots: (...args: unknown[]) => mockedFormalDefaults.listStagedSnapshots(...args),
    removeStagedSnapshot: (...args: unknown[]) => mockedFormalDefaults.removeStagedSnapshot(...args),
  }
})

import {
  formatRelationshipLines,
  normalizeRelationshipInputs,
  runDraftAccept,
  runEntityUpsert,
  runSnapshotCommit,
  type FormalCommitDeps,
} from "./formal-commit-tools"
import type { StagedSnapshotSummary } from "./snapshot-staging-tool"

function makeDraft(overrides: Partial<ChapterDraft> = {}): ChapterDraft {
  return {
    id: "draft_ch1",
    chapterName: "第1章 开局.md",
    content: "第一章正式内容，字数充足。",
    createdAt: 1700000001000,
    status: "draft",
    revisionRound: 1,
    adoptionGate: {
      status: "passed",
    },
    ...overrides,
  }
}

function makeStaged(chapterNumber: number, payload: Record<string, unknown> = { summary: `第${chapterNumber}章摘要` }): StagedSnapshotSummary {
  const rawSnapshotJson = JSON.stringify({ chapterNumber, ...payload })
  return {
    chapterNumber,
    path: `/proj/.novel/staging/snapshots/ch-${chapterNumber}.json`,
    stagedAt: "2026-12-26T00:00:00.000Z",
    sha256: "a".repeat(64),
    summaryPreview: `第${chapterNumber}章摘要`,
    rawSnapshotJson,
  }
}

function makeDeps(overrides: Partial<FormalCommitDeps> = {}): FormalCommitDeps {
  return {
    listDrafts: vi.fn(async () => []),
    readDraft: vi.fn(async () => null),
    listChapters: vi.fn(async () => [
      { name: "第1章 开局.md", path: "/proj/wiki/chapters/第1章 开局.md" },
      { name: "第2章 进阶.md", path: "/proj/wiki/chapters/第2章 进阶.md" },
    ]),
    resolveAdoptionTarget: vi.fn(async (_pp, draft) => `/proj/wiki/chapters/${draft.chapterName}`),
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
      archivedIds: ["draft_old_1"],
      keptIds: ["draft_ch1"],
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
      ingestResult: { snapshot: { chapterNumber: 1 }, canonOutcome: { status: "ok", edgesWritten: 3 } },
    }) as unknown as Awaited<ReturnType<FormalCommitDeps["commitInteractiveSnapshot"]>>),
    getConfigs: vi.fn(() => ({
      novelConfig: { novelMode: true, autoIngestOnSave: true } as unknown as ReturnType<FormalCommitDeps["getConfigs"]>["novelConfig"],
      llmConfig: { provider: "openai", apiKey: "", baseUrl: "", model: "" } as unknown as ReturnType<FormalCommitDeps["getConfigs"]>["llmConfig"],
    })),
    bumpDataVersion: vi.fn(),
    createDirectory: vi.fn(async () => {}),
    writeFileAtomic: vi.fn(async () => {}),
    resolveEntityPath: vi.fn<FormalCommitDeps["resolveEntityPath"]>(
      async (pp, nameOrSlug, options) =>
        `${pp}/wiki/entities/${options?.subtype ?? "other"}s/${nameOrSlug}.md`,
    ),
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe("formal-commit-tools — runDraftAccept", () => {
  it("accepts a single ready draft, auto-commits its staged snapshot, and bumps dataVersion", async () => {
    const draft = makeDraft()
    const sha = await computeCheckpointDigest(draft.content)
    const staged = makeStaged(1)
    const deps = makeDeps({
      readDraft: vi.fn(async () => draft),
      listStagedSnapshots: vi.fn(async () => [staged]),
    })

    const out = await runDraftAccept(
      "/proj",
      { draftId: draft.id, expectedSha256: sha, archiveStaleDrafts: true },
      deps,
    )

    expect(out.acceptedCount).toBe(1)
    expect(out.failedCount).toBe(0)
    expect(out.snapshotCommittedCount).toBe(1)
    expect(deps.acceptChapterDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        projectPath: "/proj",
        draftId: draft.id,
        confirmed: true,
        expectedDraftContent: draft.content,
        // #201.8：未显式传 force: true 时必须透传 force: false，保留 baseSnapshotId 乐观锁
        force: false,
      }),
    )
    expect(deps.prepareInteractiveSnapshot).toHaveBeenCalledTimes(1)
    expect(deps.commitInteractiveSnapshot).toHaveBeenCalledWith(
      "/proj",
      expect.anything(),
      expect.objectContaining({ confirmed: true, verifyReadback: true }),
    )
    expect(deps.removeStagedSnapshot).toHaveBeenCalledWith("/proj", 1)
    expect(deps.archiveStaleDrafts).toHaveBeenCalledWith("/proj", {
      keepLatestPerChapter: 1,
      formalChapterNumbers: new Set([1, 2]),
      archiveUnreviewedForFormalChapters: true,
      actor: "mcp:draft.accept",
    })
    expect(deps.bumpDataVersion).toHaveBeenCalled()
  })

  it("blocks non-ready draft by default and allows explicit force=true override", async () => {
    const unready = makeDraft({
      id: "draft_unready",
      adoptionGate: { status: "unassessed" },
    })
    const deps = makeDeps({ readDraft: vi.fn(async () => unready) })

    await expect(runDraftAccept("/proj", { draftId: unready.id }, deps)).rejects.toThrow("DRAFT_NOT_READY")

    const forced = await runDraftAccept(
      "/proj",
      { draftId: unready.id, force: true, commitStagedSnapshot: false },
      deps,
    )
    expect(forced.acceptedCount).toBe(1)
    expect((forced.results as Array<Record<string, unknown>>)[0]?.forced).toBe(true)
    expect(deps.acceptChapterDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        draftId: unready.id,
        force: true,
      }),
    )
  })

  it("#201.9: preserves autoIngestOnSave when commitStagedSnapshot is default true but no staged/inline snapshot exists", async () => {
    const draft = makeDraft()
    const deps = makeDeps({
      readDraft: vi.fn(async () => draft),
      listStagedSnapshots: vi.fn(async () => []),
    })

    const out = await runDraftAccept("/proj", { draftId: draft.id }, deps)
    expect(out.acceptedCount).toBe(1)
    expect(out.snapshotCommittedCount).toBe(0)
    expect(deps.acceptDraftAndIngest).toHaveBeenCalledWith(
      expect.objectContaining({
        novelConfig: expect.objectContaining({ autoIngestOnSave: true }),
      }),
    )
  })

  it("#201.9: suppresses autoIngestOnSave only when willCommitSnapshot is true (staged or inline snapshot)", async () => {
    const draft = makeDraft()
    const deps = makeDeps({
      readDraft: vi.fn(async () => draft),
      listStagedSnapshots: vi.fn(async () => [makeStaged(1)]),
    })

    await runDraftAccept("/proj", { draftId: draft.id }, deps)
    expect(deps.acceptDraftAndIngest).toHaveBeenCalledWith(
      expect.objectContaining({
        novelConfig: expect.objectContaining({ autoIngestOnSave: false }),
      }),
    )
  })

  it("rejects already-saved draft, missing draft, SHA256 mismatch, and missing target params", async () => {
    const saved = makeDraft({ status: "saved" })
    const ready = makeDraft()
    const deps = makeDeps({
      readDraft: vi.fn(async (_pp, id) => (id === "saved_1" ? saved : id === "ready_1" ? ready : null)),
    })

    await expect(runDraftAccept("/proj", {}, deps)).rejects.toThrow("需要提供")
    await expect(runDraftAccept("/proj", { draftId: "missing" }, deps)).rejects.toThrow("DRAFT_NOT_FOUND")
    await expect(runDraftAccept("/proj", { draftId: "saved_1" }, deps)).rejects.toThrow("DRAFT_ALREADY_SAVED")
    await expect(
      runDraftAccept("/proj", { draftId: "ready_1", expectedSha256: "0".repeat(64) }, deps),
    ).rejects.toThrow("SHA256_MISMATCH")
  })

  it("acceptAllReady selects latest ready draft per chapter in ascending chapter order", async () => {
    const d2 = makeDraft({ id: "d2", chapterName: "第2章.md", createdAt: 100 })
    const d1Old = makeDraft({ id: "d1_old", chapterName: "第1章.md", createdAt: 100, revisionRound: 1 })
    const d1New = makeDraft({ id: "d1_new", chapterName: "第1章.md", createdAt: 200, revisionRound: 2 })
    const d3NotReady = makeDraft({
      id: "d3_bad",
      chapterName: "第3章.md",
      adoptionGate: { status: "blocked" },
    })
    const acceptOrder: string[] = []
    const deps = makeDeps({
      listDrafts: vi.fn(async () => [d2, d1Old, d1New, d3NotReady]),
      acceptChapterDraft: vi.fn(async (input) => {
        acceptOrder.push(input.draftId)
        return {} as Awaited<ReturnType<FormalCommitDeps["acceptChapterDraft"]>>
      }),
    })

    const out = await runDraftAccept("/proj", { acceptAllReady: true, commitStagedSnapshot: false }, deps)
    expect(out.acceptedCount).toBe(2)
    expect(acceptOrder).toEqual(["d1_new", "d2"])
  })

  it("returns zero-accepted summary when acceptAllReady finds no ready drafts and supports stopOnError=false in batch", async () => {
    const emptyDeps = makeDeps({ listDrafts: vi.fn(async () => []) })
    const emptyOut = await runDraftAccept("/proj", { acceptAllReady: true, archiveStaleDrafts: true }, emptyDeps)
    expect(emptyOut.acceptedCount).toBe(0)
    expect(emptyOut.archivedStale).toBeTruthy()

    const bad = makeDraft({
      id: "d_bad",
      chapterName: "第1章.md",
      adoptionGate: { status: "blocked" },
    })
    const good = makeDraft({ id: "d_good", chapterName: "第2章.md" })
    const batchDeps = makeDeps({
      readDraft: vi.fn(async (_pp, id) => (id === "d_bad" ? bad : good)),
    })
    const partial = await runDraftAccept(
      "/proj",
      { draftIds: ["d_bad", "d_good"], commitStagedSnapshot: false, stopOnError: false },
      batchDeps,
    )
    expect(partial.acceptedCount).toBe(1)
    expect(partial.failedCount).toBe(1)
  })

  it("supports inline snapshot during single draft accept", async () => {
    const draft = makeDraft({ id: "d_inline", chapterName: "第1章.md" })
    const deps = makeDeps({ readDraft: vi.fn(async () => draft) })
    const out = await runDraftAccept(
      "/proj",
      { draftId: draft.id, snapshot: { summary: "inline snap" } },
      deps,
    )
    expect(out.snapshotCommittedCount).toBe(1)
    expect(deps.removeStagedSnapshot).not.toHaveBeenCalled()
  })
})

describe("formal-commit-tools — runSnapshotCommit", () => {
  it("commits all staged snapshots in ascending chapter order and removes staging files", async () => {
    const order: number[] = []
    const deps = makeDeps({
      listStagedSnapshots: vi.fn(async () => [makeStaged(2), makeStaged(1)]),
      prepareInteractiveSnapshot: vi.fn(async (_pp, chapterPath, chapterNumber) => {
        order.push(chapterNumber)
        return {
          ok: true as const,
          prepared: { chapterNumber, readPath: chapterPath } as unknown as Extract<
            Awaited<ReturnType<FormalCommitDeps["prepareInteractiveSnapshot"]>>,
            { ok: true }
          >["prepared"],
        }
      }),
    })

    const out = await runSnapshotCommit("/proj", { commitAllStaged: true }, deps)
    expect(out.committedCount).toBe(2)
    expect(out.formalMemoryMutated).toBe(true)
    expect(order).toEqual([1, 2])
    expect(deps.removeStagedSnapshot).toHaveBeenCalledTimes(2)
  })

  it("handles inline snapshot, empty staging, missing formal chapter, SHA mismatch, missing staged file, and prepare error", async () => {
    const deps = makeDeps({
      listStagedSnapshots: vi.fn(async () => [makeStaged(1)]),
      listChapters: vi.fn(async () => [{ name: "第1章.md", path: "/proj/wiki/chapters/第1章.md" }]),
    })

    // inline snapshot succeeds without deleting staging
    const inlineRes = await runSnapshotCommit(
      "/proj",
      { chapterNumber: 1, snapshot: { summary: "direct" } },
      deps,
    )
    expect(inlineRes.committedCount).toBe(1)
    expect(deps.removeStagedSnapshot).not.toHaveBeenCalled()

    // missing params / missing staged / sha mismatch
    await expect(runSnapshotCommit("/proj", {}, deps)).rejects.toThrow("需要提供")
    await expect(runSnapshotCommit("/proj", { chapterNumber: 9 }, deps)).rejects.toThrow("STAGED_SNAPSHOT_NOT_FOUND")
    await expect(
      runSnapshotCommit("/proj", { chapterNumber: 1, expectedSha256: "b".repeat(64) }, deps),
    ).rejects.toThrow("SHA256_MISMATCH")

    // missing formal chapter
    const noChapDeps = makeDeps({
      listStagedSnapshots: vi.fn(async () => [makeStaged(1)]),
      listChapters: vi.fn(async () => []),
    })
    await expect(runSnapshotCommit("/proj", { chapterNumber: 1 }, noChapDeps)).rejects.toThrow(
      "FORMAL_CHAPTER_MISSING",
    )

    // prepare failure
    const badPrepDeps = makeDeps({
      listStagedSnapshots: vi.fn(async () => [makeStaged(1)]),
      prepareInteractiveSnapshot: vi.fn(async () => ({
        ok: false as const,
        errorCode: "invalid_json" as const,
        error: "bad json",
      })),
    })
    await expect(runSnapshotCommit("/proj", { chapterNumber: 1 }, badPrepDeps)).rejects.toThrow(
      "SNAPSHOT_PREPARE_FAILED",
    )

    // empty staged directory
    const emptyRes = await runSnapshotCommit("/proj", { commitAllStaged: true }, makeDeps())
    expect(emptyRes.committedCount).toBe(0)
    expect(emptyRes.formalMemoryMutated).toBe(false)
  })
})

describe("formal-commit-tools — runEntityUpsert & relationship helpers", () => {
  it("writes planning entity markdown with frontmatter, aliases, details, and wikilink relationships", async () => {
    const deps = makeDeps()
    const out = await runEntityUpsert(
      "/proj",
      {
        entityType: "faction",
        name: "青云宗",
        summary: "北境第一正道宗门。",
        aliases: ["青云", "北宗"],
        details: ["门规森严", "护山大阵镇压灵脉"],
        relationships: [
          { target: "周守业", relation: "隶属", note: "外门执事" },
          { target: "天机阁", relation: "敌对" },
        ],
      },
      deps,
    )

    expect(out.entityType).toBe("organization")
    expect(out.relationshipCount).toBe(2)
    expect(deps.createDirectory).toHaveBeenCalled()
    expect(deps.writeFileAtomic).toHaveBeenCalledTimes(1)
    const written = (deps.writeFileAtomic as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as string
    expect(written).toContain("type: entity")
    expect(written).toContain('entity_subtype: "organization"')
    expect(written).toContain("## 关联关系")
    expect(written).toContain("- [[周守业]] — 隶属（外门执事）")
    expect(written).toContain("- [[天机阁]] — 敌对")
  })

  it("validates invalid entityType, blank name/summary, and malformed relationships", async () => {
    const deps = makeDeps()
    await expect(runEntityUpsert("/proj", { entityType: "bad", name: "x", summary: "y" }, deps)).rejects.toThrow(
      "entityType",
    )
    await expect(runEntityUpsert("/proj", { entityType: "location", name: "  ", summary: "y" }, deps)).rejects.toThrow(
      "name",
    )
    await expect(
      runEntityUpsert("/proj", { entityType: "location", name: "青云山", summary: "" }, deps),
    ).rejects.toThrow("summary")
    expect(() => normalizeRelationshipInputs("not-arr", "entity.upsert")).toThrow("数组")
    expect(() => normalizeRelationshipInputs([{}], "entity.upsert")).toThrow("target")
    expect(formatRelationshipLines([{ target: "甲", relation: "师徒" }])).toEqual(["- [[甲]] — 师徒"])
  })

  it("covers default deps wiring, snapshot/draft batch edge branches, and entity edge branches", async () => {
    // 1. 不传 depOverrides：覆盖 buildDefaultDeps 的全部默认箭头函数及 store.getState() 为空回退
    const bumpSpy = vi.fn()
    const readyDraft = makeDraft({ id: "d_def", chapterName: "第1章 开局.md" })
    mockedFormalDefaults.listChapterDrafts.mockResolvedValueOnce([readyDraft])
    mockedFormalDefaults.readChapterDraftById.mockResolvedValueOnce(readyDraft)
    mockedFormalDefaults.resolveChapterDraftAdoptionTarget.mockResolvedValueOnce(
      "/proj/wiki/chapters/第1章 开局.md",
    )
    mockedFormalDefaults.acceptChapterDraftWithLifecycle.mockResolvedValueOnce({})
    mockedFormalDefaults.acceptDraftAndIngest.mockImplementationOnce(async (input) => {
      await input.accept(input.formalChapterPath)
      return { formalChapterPath: input.formalChapterPath, ingest: "ok" }
    })
    mockedFormalDefaults.listStagedSnapshots.mockResolvedValueOnce([])
    mockedFormalDefaults.getState.mockReturnValue({
      novelConfig: { autoIngestOnSave: false },
      llmConfig: { provider: "openai", apiKey: "", baseUrl: "", model: "" },
      novelMode: false,
      bumpDataVersion: bumpSpy,
    })

    const defAccept = await runDraftAccept("/proj", { acceptAllReady: true })
    expect(defAccept.acceptedCount).toBe(1)
    expect(bumpSpy).toHaveBeenCalledTimes(1)

    // draft.accept 单篇走默认 readDraft
    mockedFormalDefaults.getState.mockReturnValue(null)
    mockedFormalDefaults.listStagedSnapshots.mockResolvedValueOnce([])
    mockedFormalDefaults.resolveChapterDraftAdoptionTarget.mockResolvedValueOnce(
      "/proj/wiki/chapters/第1章 开局.md",
    )
    mockedFormalDefaults.acceptChapterDraftWithLifecycle.mockResolvedValueOnce({})
    mockedFormalDefaults.acceptDraftAndIngest.mockImplementationOnce(async (input) => {
      await input.accept(input.formalChapterPath)
      return { formalChapterPath: input.formalChapterPath, ingest: "ok" }
    })
    const defSingle = await runDraftAccept("/proj", { draftId: "d_def" })
    expect(defSingle.acceptedCount).toBe(1)

    // snapshot.commit 走默认 listChapters + getState()==null
    mockedFormalDefaults.listScopeFiles.mockResolvedValueOnce([
      { name: "prologue.md", path: "/proj/wiki/chapters/第1章.md" },
    ])
    mockedFormalDefaults.listStagedSnapshots.mockResolvedValueOnce([makeStaged(1)])
    mockedFormalDefaults.getState.mockReturnValueOnce(null)
    mockedFormalDefaults.prepareInteractiveChapterSnapshot.mockResolvedValueOnce({
      ok: true,
      prepared: { chapterNumber: 1 },
    })
    mockedFormalDefaults.commitInteractiveChapterSnapshot.mockResolvedValueOnce({
      memoryStatus: "committed",
      ingestResult: { snapshot: null, canonOutcome: undefined },
    })
    const defSnap = await runSnapshotCommit("/proj", { chapterNumber: 1 })
    expect(defSnap.committedCount).toBe(1)
    expect((defSnap.results as Array<Record<string, unknown>>)[0]?.stagedFileRemoved).toBe(false)
    expect((defSnap.results as Array<Record<string, unknown>>)[0]?.canonOutcome).toBeNull()

    // snapshot.commit: chapterNumbers 去重升序排序 + stopOnError=false 部分失败 + stopOnError=true 多章中断
    const snapDeps = makeDeps({
      listStagedSnapshots: vi.fn(async () => [makeStaged(1), makeStaged(2)]),
      listChapters: vi.fn(async () => [{ name: "第2章.md", path: "/proj/wiki/chapters/第2章.md" }]),
    })
    const partialSnap = await runSnapshotCommit(
      "/proj",
      { chapterNumbers: [2, 1, 2], stopOnError: false },
      snapDeps,
    )
    expect(partialSnap.committedCount).toBe(1)
    expect(partialSnap.failedCount).toBe(1)

    const stopSnap = await runSnapshotCommit(
      "/proj",
      { chapterNumbers: [1, 2], stopOnError: true },
      snapDeps,
    )
    expect(stopSnap.committedCount).toBe(0)
    expect(stopSnap.failedCount).toBe(1)

    // snapshot.commit: inline snapshot 校验 expectedSha256（匹配与不匹配）
    const inlineObj = { summary: "sha-check" }
    const inlineJson = JSON.stringify({ ...inlineObj, chapterNumber: 1 }, null, 2)
    const inlineSha = await computeCheckpointDigest(inlineJson)
    const shaOk = await runSnapshotCommit(
      "/proj",
      { chapterNumber: 1, snapshot: inlineObj, expectedSha256: inlineSha },
      makeDeps(),
    )
    expect(shaOk.committedCount).toBe(1)
    await expect(
      runSnapshotCommit(
        "/proj",
        { chapterNumber: 1, snapshot: inlineObj, expectedSha256: "f".repeat(64) },
        makeDeps(),
      ),
    ).rejects.toThrow("SHA256_MISMATCH")

    // draft.accept: partial / manual / non-manual / 同 createdAt 按 revisionRound 胜出 / 无章号草稿 / draftIds 排序
    const dPartial = makeDraft({ id: "d_partial", chapterName: "第1章.md", partial: true })
    const dManual = makeDraft({
      id: "d_manual",
      chapterName: "番外甲",
      adoptionGate: undefined,
      sourceConversationId: "manual",
      createdAt: 500,
      revisionRound: 1,
    })
    const dManualNew = makeDraft({
      id: "d_manual_new",
      chapterName: "番外甲",
      adoptionGate: undefined,
      sourceConversationId: "manual",
      createdAt: 500,
      revisionRound: 3,
    })
    const dUnassessed = makeDraft({
      id: "d_unassessed",
      chapterName: "番外乙",
      adoptionGate: undefined,
      sourceConversationId: "agent",
    })
    const dCh2 = makeDraft({ id: "d_ch2", chapterName: "第2章.md", createdAt: 100 })
    const dCh1 = makeDraft({ id: "d_ch1", chapterName: "第1章.md", createdAt: 200 })
    const dExtra = makeDraft({ id: "d_extra", chapterName: "序章", createdAt: 300 })

    const acceptAllRes = await runDraftAccept(
      "/proj",
      { acceptAllReady: true, commitStagedSnapshot: false, archiveStaleDrafts: true },
      makeDeps({
        listDrafts: vi.fn(async () => [dPartial, dManual, dManualNew, dUnassessed, dCh2, dCh1, dExtra]),
        archiveStaleDrafts: vi.fn(async () => ({ archivedIds: [], keptIds: [] }) as never),
      }),
    )
    expect(acceptAllRes.acceptedCount).toBe(4)

    // draftIds 排序与无章号草稿
    const byIdsOrder: string[] = []
    await runDraftAccept(
      "/proj",
      { draftIds: ["d_extra", "d_ch2", "d_ch1"], commitStagedSnapshot: false },
      makeDeps({
        readDraft: vi.fn(async (_pp, id) =>
          id === "d_extra" ? dExtra : id === "d_ch2" ? dCh2 : dCh1,
        ),
        acceptChapterDraft: vi.fn(async (input) => {
          byIdsOrder.push(input.draftId)
          return {} as never
        }),
      }),
    )
    expect(byIdsOrder).toEqual(["d_ch1", "d_ch2", "d_extra"])

    // stopOnError=true 多章首章失败立即中断
    const stopAccept = await runDraftAccept(
      "/proj",
      { draftIds: ["d_partial", "d_ch2"], commitStagedSnapshot: false, stopOnError: true },
      makeDeps({
        readDraft: vi.fn(async (_pp, id) => (id === "d_partial" ? dPartial : dCh2)),
      }),
    )
    expect(stopAccept.acceptedCount).toBe(0)
    expect(stopAccept.failedCount).toBe(1)

    // acceptAllReady 为空且 archiveStaleDrafts: false
    const emptyNoArchive = await runDraftAccept(
      "/proj",
      { acceptAllReady: true, archiveStaleDrafts: false },
      makeDeps({ listDrafts: vi.fn(async () => []) }),
    )
    expect(emptyNoArchive.archivedStale).toBeNull()

    // entity.upsert: relationships null/非对象元素、无 "/" 路径跳过 createDirectory、空 aliases/details
    expect(normalizeRelationshipInputs(null, "entity.upsert")).toEqual([])
    expect(() => normalizeRelationshipInputs(["bad"], "entity.upsert")).toThrow("必须是对象")
    const noSlashDeps = makeDeps({
      resolveEntityPath: vi.fn(async () => "plain-entity.md"),
    })
    const entOut = await runEntityUpsert(
      "/proj",
      { entityType: "concept", name: "道心", summary: "核心设定概念。" },
      noSlashDeps,
    )
    expect(entOut.relationshipCount).toBe(0)
    expect(noSlashDeps.createDirectory).toHaveBeenCalledTimes(1)

    // entity.upsert 非字符串类型/name/summary/aliases/details 与 snapshot expectedSha256 回退计算
    await expect(runEntityUpsert("/proj", { entityType: 123, name: "x", summary: "y" }, noSlashDeps)).rejects.toThrow("entityType")
    await expect(runEntityUpsert("/proj", { entityType: "item", name: 123, summary: "y" }, noSlashDeps)).rejects.toThrow("name")
    await expect(runEntityUpsert("/proj", { entityType: "item", name: "玉佩", summary: 123 }, noSlashDeps)).rejects.toThrow("summary")
    const filteredEnt = await runEntityUpsert(
      "/proj",
      {
        entityType: "item",
        name: "玉佩",
        summary: "古玉。",
        aliases: ["  ", 42, "玄玉"],
        details: ["", null, "温润"],
      },
      makeDeps(),
    )
    expect(filteredEnt.relationshipCount).toBe(0)
    const noChDraftRes = await runDraftAccept(
      "/proj",
      { draftId: "d_extra", commitStagedSnapshot: false },
      makeDeps({ readDraft: vi.fn(async () => dExtra) }),
    )
    expect(noChDraftRes.acceptedCount).toBe(1)
  })

  it("Issue #150: draft.accept / snapshot.commit / entity.upsert 强制校验资源租约，冲突时先阻断不落盘", async () => {
    const draft1 = makeDraft({ id: "d_lease_1", chapterName: "第1章 开局.md" })
    const makeConflict = (resource: string, holder = "other-agent") => ({
      ok: false as const,
      code: "LEASE_CONFLICT" as const,
      resource,
      activeLease: {
        resource,
        holder,
        etag: "etag-other",
        acquiredAt: 1_700_000_000_000,
        renewedAt: 1_700_000_000_000,
        expiresAt: 1_700_000_600_000,
        revision: 1,
      },
    })

    // 1) draft.accept 遇 chapter:1 租约冲突 -> 拒绝且不调 acceptDraftAndIngest
    const blockedAcceptDeps = makeDeps({
      readDraft: vi.fn(async () => draft1),
      assertLease: vi.fn(async (_pp, input) =>
        input.resource === "chapter:1" && input.holder !== "writer-1"
          ? makeConflict("chapter:1", "writer-1")
          : { ok: true as const, leaseEnforced: true, resource: input.resource },
      ),
    })
    await expect(
      runDraftAccept("/proj", { draftId: "d_lease_1", commitStagedSnapshot: false }, blockedAcceptDeps),
    ).rejects.toThrow("LEASE_CONFLICT")
    expect(blockedAcceptDeps.acceptDraftAndIngest).not.toHaveBeenCalled()

    // 2) draft.accept 携带 staged snapshot 时遇 canon 租约冲突 -> 在写正式章前即阻断
    const canonBlockedAcceptDeps = makeDeps({
      readDraft: vi.fn(async () => draft1),
      listStagedSnapshots: vi.fn(async () => [makeStaged(1)]),
      assertLease: vi.fn(async (_pp, input) =>
        input.resource === "canon"
          ? makeConflict("canon", "canon-keeper")
          : { ok: true as const, leaseEnforced: false, resource: input.resource },
      ),
    })
    await expect(
      runDraftAccept("/proj", { draftId: "d_lease_1", commitStagedSnapshot: true }, canonBlockedAcceptDeps),
    ).rejects.toThrow("LEASE_CONFLICT")
    expect(canonBlockedAcceptDeps.acceptDraftAndIngest).not.toHaveBeenCalled()

    // 3) draft.accept 提供匹配 leaseHolder + leaseEtag 后正常放行
    const allowedAccept = await runDraftAccept(
      "/proj",
      { draftId: "d_lease_1", commitStagedSnapshot: false, leaseHolder: "writer-1", leaseEtag: "etag-1" },
      blockedAcceptDeps,
    )
    expect(allowedAccept.acceptedCount).toBe(1)

    // 4) snapshot.commit 遇 canon 租约冲突 -> 拒绝且不调 commitInteractiveSnapshot
    const blockedSnapDeps = makeDeps({
      assertLease: vi.fn(async (_pp, input) =>
        input.resource === "canon" && input.holder !== "canon-keeper"
          ? makeConflict("canon", "canon-keeper")
          : { ok: true as const, leaseEnforced: true, resource: input.resource },
      ),
    })
    await expect(
      runSnapshotCommit("/proj", { chapterNumber: 1, snapshot: { summary: "s1" } }, blockedSnapDeps),
    ).rejects.toThrow("LEASE_CONFLICT")
    expect(blockedSnapDeps.commitInteractiveSnapshot).not.toHaveBeenCalled()

    const allowedSnap = await runSnapshotCommit(
      "/proj",
      { chapterNumber: 1, snapshot: { summary: "s1" }, leaseHolder: "canon-keeper" },
      blockedSnapDeps,
    )
    expect(allowedSnap.committedCount).toBe(1)

    // 5) entity.upsert 遇 planning 租约冲突 -> 拒绝且不写盘
    const blockedEntDeps = makeDeps({
      assertLease: vi.fn(async (_pp, input) =>
        input.resource === "planning" && input.holder !== "architect-1"
          ? makeConflict("planning", "architect-1")
          : { ok: true as const, leaseEnforced: true, resource: input.resource },
      ),
    })
    await expect(
      runEntityUpsert("/proj", { entityType: "location", name: "玄天宗", summary: "主宗门。" }, blockedEntDeps),
    ).rejects.toThrow("LEASE_CONFLICT")
    expect(blockedEntDeps.writeFileAtomic).not.toHaveBeenCalled()

    const allowedEnt = await runEntityUpsert(
      "/proj",
      { entityType: "location", name: "玄天宗", summary: "主宗门。", leaseHolder: "architect-1" },
      blockedEntDeps,
    )
    expect(allowedEnt.name).toBe("玄天宗")
  })

  it("Issue #156.1: pre-commit snapshot sanity gate blocks hollow snapshots, living-character death-word contamination, and unregistered entities", async () => {
    const deps = makeDeps()
    // 1) 空摘要空壳快照 -> 拦截，不调用 prepareInteractiveSnapshot / commitInteractiveSnapshot
    await expect(
      runSnapshotCommit("/proj", { chapterNumber: 1, snapshot: { summary: "   " } }, deps),
    ).rejects.toThrow("SNAPSHOT_SANITY_BLOCKED")
    expect(deps.prepareInteractiveSnapshot).not.toHaveBeenCalled()
    expect(deps.commitInteractiveSnapshot).not.toHaveBeenCalled()

    // 2) 5 核心明细全空壳 -> 拦截
    await expect(
      runSnapshotCommit(
        "/proj",
        {
          chapterNumber: 1,
          snapshot: {
            summary: "第1章摘要",
            characterDetails: {},
            locationDetails: {},
            organizationDetails: {},
            itemDetails: {},
            eventDetails: {},
          },
        },
        deps,
      ),
    ).rejects.toThrow("HOLLOW_DETAIL_FIELDS")

    // 3) 活人状态误含死亡词 -> 拦截
    const livingDeps = makeDeps({
      loadSnapshotSanityOptions: vi.fn(async () => ({
        knownLivingCharacters: ["林渊"],
        registeredEntities: ["林渊"],
      })),
    })
    await expect(
      runSnapshotCommit(
        "/proj",
        {
          chapterNumber: 1,
          snapshot: {
            summary: "林渊遇险后记录污染。",
            characters: ["林渊"],
            characterStateChanges: ["林渊：身亡战死，仍存活"],
          },
        },
        livingDeps,
      ),
    ).rejects.toThrow("LIVING_CHARACTER_DEATH_WORD_CONTAMINATION")

    // Issue #216-1：非死亡习语「濒死」不再被误判为死亡污染
    await expect(
      runSnapshotCommit(
        "/proj",
        {
          chapterNumber: 1,
          snapshot: {
            summary: "林渊险死还生。",
            characters: ["林渊"],
            characterStateChanges: ["林渊：濒死重伤，仍存活"],
          },
        },
        livingDeps,
      ),
    ).resolves.toMatchObject({ committedCount: 1, failedCount: 0 })

    // 4) 未注册实体 -> 拦截
    await expect(
      runSnapshotCommit(
        "/proj",
        {
          chapterNumber: 1,
          snapshot: {
            summary: "陌生人登场。",
            characters: ["林渊", "黑衣未登记客"],
          },
        },
        livingDeps,
      ),
    ).rejects.toThrow("UNREGISTERED_ENTITY")
  })

  it("Issue #219-1: draft.accept 支持 dryRun=true 零落盘批量预检与 async=true 后台 Job 创建", async () => {
    const draft1 = makeDraft({ id: "draft_dry_1", chapterName: "第1章 开局.md" })
    const draft2 = makeDraft({
      id: "draft_dry_2",
      chapterName: "第2章 进阶.md",
      adoptionGate: { status: "blocked" },
    })
    const acceptDraftSpy = vi.fn(async () => ({}) as never)
    const deps = makeDeps({
      readDraft: vi.fn(async (_pp, id) => (id === draft1.id ? draft1 : id === draft2.id ? draft2 : null)),
      listStagedSnapshots: vi.fn(async () => [makeStaged(1, { summary: "第一章完整摘要内容" })]),
      acceptChapterDraft: acceptDraftSpy,
    })

    // 1) dryRun=true 零落盘
    const dryRes = await runDraftAccept(
      "/proj",
      { draftIds: [draft1.id, draft2.id], dryRun: true },
      deps,
    )
    expect(dryRes.dryRun).toBe(true)
    expect(dryRes.readyToCommit).toBe(false)
    expect(dryRes.totalTargets).toBe(2)
    expect(acceptDraftSpy).not.toHaveBeenCalled()

    // 2) async=true 立刻落盘正文并返回 jobId（后台处理快照与活文档）
    const writtenFiles = new Map<string, string>()
    const asyncDeps = makeDeps({
      readDraft: vi.fn(async (_pp, id) => (id === draft1.id ? draft1 : null)),
      listStagedSnapshots: vi.fn(async () => [makeStaged(1, { summary: "第一章完整摘要内容" })]),
      createDirectory: vi.fn(async () => {}),
      writeFileAtomic: vi.fn(async (p, c) => {
        writtenFiles.set(p, c)
      }),
    })
    const asyncRes = await runDraftAccept(
      "/proj",
      { draftId: draft1.id, async: true },
      asyncDeps,
    )
    expect(asyncRes.async).toBe(true)
    expect(typeof asyncRes.jobId).toBe("string")
    expect(asyncRes.acceptedCount).toBe(1)
    expect(writtenFiles.has("/proj/.novel/draft-accept-jobs.json")).toBe(true)
  })
})
