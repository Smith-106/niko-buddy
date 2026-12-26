// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ChapterDraft } from "@/lib/novel/control-plane"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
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
        force: true,
      }),
    )
    expect(deps.prepareInteractiveSnapshot).toHaveBeenCalledTimes(1)
    expect(deps.commitInteractiveSnapshot).toHaveBeenCalledWith(
      "/proj",
      expect.anything(),
      expect.objectContaining({ confirmed: true, verifyReadback: true }),
    )
    expect(deps.removeStagedSnapshot).toHaveBeenCalledWith("/proj", 1)
    expect(deps.archiveStaleDrafts).toHaveBeenCalledWith("/proj", { keepLatestPerChapter: 1 })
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
})
