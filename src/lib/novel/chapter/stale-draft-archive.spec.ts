// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest"
import type { ChapterDraft } from "../lifecycle-types"
import {
  appendStaleDraftArchiveAuditLog,
  classifyStaleChapterDrafts,
} from "./stale-draft-archive"

const deps = {
  getTargetKey: (_pp: string, name: string) => {
    const m = /第(\d+)章/.exec(name)
    return m ? `chapter:${Number(m[1])}` : name
  },
  getGateStatus: (d: ChapterDraft) => d.adoptionGate?.status ?? (d.partial ? "partial" : "unassessed"),
  readChapterNumber: (name: string) => {
    const m = /第(\d+)章/.exec(name)
    return m ? Number(m[1]) : undefined
  },
}

describe("stale-draft-archive", () => {
  it("always protects latest ready final draft even when a newer unreviewed draft exists", () => {
    const readyOld: ChapterDraft = {
      id: "d_ready_v1",
      chapterName: "第01章",
      content: "ready",
      createdAt: 100,
      status: "draft",
      adoptionGate: { status: "passed" },
    }
    const readyNew: ChapterDraft = {
      id: "d_ready_v2",
      chapterName: "第01章",
      content: "ready v2",
      createdAt: 200,
      status: "draft",
      adoptionGate: { status: "passed" },
    }
    const unreviewedOld: ChapterDraft = {
      id: "d_unrev_0",
      chapterName: "第01章",
      content: "old unrev",
      createdAt: 50,
      status: "draft",
    }
    const wipNewest: ChapterDraft = {
      id: "d_wip_new",
      chapterName: "第01章",
      content: "wip",
      createdAt: 300,
      status: "draft",
    }

    const res = classifyStaleChapterDrafts(
      "/proj",
      [readyOld, readyNew, unreviewedOld, wipNewest],
      { keepLatestPerChapter: 1 },
      deps,
    )
    expect(res.protectedReadyIds).toEqual(["d_ready_v2"])
    expect(res.kept.map((d) => d.id).sort()).toEqual(["d_ready_v2", "d_wip_new"])
    expect(res.toArchive.map((item) => [item.draft.id, item.reason])).toEqual([
      ["d_ready_v1", "superseded_by_newer_ready"],
      ["d_unrev_0", "early_unreviewed_superseded_by_ready"],
    ])
  })

  it("archives unreviewed drafts for already-formalized chapters and appends JSONL audit log", async () => {
    const unrevFormal: ChapterDraft = {
      id: "d_obsolete",
      chapterName: "第02章",
      content: "old",
      createdAt: 100,
      status: "draft",
    }
    const res = classifyStaleChapterDrafts(
      "/proj",
      [unrevFormal],
      { formalChapterNumbers: new Set([2]), archiveUnreviewedForFormalChapters: true },
      deps,
    )
    expect(res.toArchive).toHaveLength(1)
    expect(res.toArchive[0]?.reason).toBe("early_unreviewed_obsolete_formal")

    const badName: ChapterDraft = {
      id: "d_bad_name",
      chapterName: "",
      content: "bad",
      createdAt: 10,
      status: "draft",
    }
    const skippedBad = classifyStaleChapterDrafts(
      "/proj",
      [badName],
      { keepLatestPerChapter: 1 },
      {
        ...deps,
        getTargetKey: (_pp, name) => {
          if (!name) throw new Error("empty name")
          return name
        },
      },
    )
    expect(skippedBad.skippedIds).toEqual(["d_bad_name"])

    const savedDraft: ChapterDraft = { id: "d_saved", chapterName: "第02章", content: "s", createdAt: 1, status: "saved" }
    const otherChapter: ChapterDraft = { id: "d_other", chapterName: "第03章", content: "o", createdAt: 2, status: "draft" }
    const filtered = classifyStaleChapterDrafts(
      "/proj",
      [savedDraft, otherChapter, unrevFormal],
      { targetKey: "chapter:2", keepLatestPerChapter: Number.NaN },
      deps,
    )
    expect(filtered.skippedIds).toEqual(["d_saved", "d_other"])

    const undefinedOpts = classifyStaleChapterDrafts(
      "/proj",
      [unrevFormal, { ...unrevFormal, id: "d_unrev_tie", createdAt: 100 }],
      undefined,
      deps,
    )
    expect(undefinedOpts.kept).toHaveLength(1)
    expect(undefinedOpts.toArchive).toHaveLength(1)

    const blankTargetKey = classifyStaleChapterDrafts(
      "/proj",
      [unrevFormal],
      { targetKey: "   ", keepLatestPerChapter: 2 },
      deps,
    )
    expect(blankTargetKey.kept).toHaveLength(1)

    const partialPassedFormal: ChapterDraft = {
      id: "d_partial_pass_formal",
      chapterName: "第02章",
      content: "partial ok",
      createdAt: 200,
      status: "draft",
      partial: true,
      adoptionGate: { status: "passed" },
    }
    const partialFormalMixed = classifyStaleChapterDrafts(
      "/proj",
      [unrevFormal, partialPassedFormal],
      { formalChapterNumbers: new Set([2]), archiveUnreviewedForFormalChapters: true },
      deps,
    )
    expect(partialFormalMixed.kept.map((d) => d.id)).toEqual(["d_partial_pass_formal"])
    expect(partialFormalMixed.toArchive.map((d) => d.draft.id)).toEqual(["d_obsolete"])

    const partialPassedOlder: ChapterDraft = {
      id: "d_partial_pass_old",
      chapterName: "第04章",
      content: "partial old",
      createdAt: 10,
      revisionRound: 1,
      status: "draft",
      partial: true,
      adoptionGate: { status: "passed" },
    }
    const partialPassedNewer: ChapterDraft = {
      id: "d_partial_pass_new",
      chapterName: "第04章",
      content: "partial new",
      createdAt: 10,
      revisionRound: 2,
      status: "draft",
    }
    const partialSuperseded = classifyStaleChapterDrafts(
      "/proj",
      [partialPassedOlder, partialPassedNewer],
      { keepLatestPerChapter: 1 },
      deps,
    )
    expect(partialSuperseded.toArchive[0]?.reason).toBe("superseded_by_newer_draft")

    const passedFormal: ChapterDraft = {
      id: "d_formal_pass",
      chapterName: "第02章",
      content: "ok",
      createdAt: 200,
      status: "draft",
      adoptionGate: { status: "passed" },
    }
    const formalMixed = classifyStaleChapterDrafts(
      "/proj",
      [unrevFormal, passedFormal],
      { formalChapterNumbers: new Set([2]), archiveUnreviewedForFormalChapters: true },
      deps,
    )
    expect(formalMixed.kept.map((d) => d.id)).toEqual(["d_formal_pass"])
    expect(formalMixed.toArchive.map((d) => d.draft.id)).toEqual(["d_obsolete"])

    const store = new Map<string, string>()
    const path = await appendStaleDraftArchiveAuditLog(
      "/proj",
      [
        {
          timestamp: "2026-12-27T00:00:00Z",
          draftId: "d_obsolete",
          chapterName: "第02章",
          targetKey: "chapter:2",
          previousGateStatus: "unassessed",
          reason: "early_unreviewed_obsolete_formal",
          actor: "test",
        },
      ],
      {
        fileExists: async (p) => store.has(p),
        readFile: async (p) => store.get(p) ?? "",
        writeFileAtomic: vi.fn(async (p, c) => {
          store.set(p, c)
        }),
      },
    )
    expect(path).toBe("/proj/.qm-drafts/archive-audit.jsonl")
    expect(store.get(path!)).toContain('"draftId":"d_obsolete"')

    const emptyLog = await appendStaleDraftArchiveAuditLog("/proj", [], {
      fileExists: async () => false,
      readFile: async () => "",
      writeFileAtomic: async () => undefined,
    })
    expect(emptyLog).toBeUndefined()

    const appendedPath = await appendStaleDraftArchiveAuditLog(
      "/proj",
      [
        {
          timestamp: "2026-12-27T00:01:00Z",
          draftId: "d_obsolete_2",
          chapterName: "第02章",
          targetKey: "chapter:2",
          previousGateStatus: "unassessed",
          reason: "early_unreviewed_obsolete_formal",
          actor: "test",
        },
      ],
      {
        fileExists: async (p) => store.has(p),
        readFile: async (p) => store.get(p) ?? "",
        writeFileAtomic: vi.fn(async (p, c) => {
          store.set(p, c)
        }),
      },
    )
    expect(store.get(appendedPath!)).toContain('"draftId":"d_obsolete"')
    expect(store.get(appendedPath!)).toContain('"draftId":"d_obsolete_2"')

    const blankExistingStore = new Map<string, string>([
      ["/proj/.qm-drafts/archive-audit.jsonl", "   \n"],
    ])
    await appendStaleDraftArchiveAuditLog(
      "/proj",
      [
        {
          timestamp: "2026-12-27T00:02:00Z",
          draftId: "d_obsolete_3",
          chapterName: "第02章",
          targetKey: "chapter:2",
          previousGateStatus: "unassessed",
          reason: "early_unreviewed_obsolete_formal",
          actor: "test",
        },
      ],
      {
        fileExists: async (p) => blankExistingStore.has(p),
        readFile: async (p) => blankExistingStore.get(p) ?? "",
        writeFileAtomic: async (p, c) => {
          blankExistingStore.set(p, c)
        },
      },
    )
    expect(blankExistingStore.get("/proj/.qm-drafts/archive-audit.jsonl")).toMatch(/^\{/)

    // 写日志异常不抛错
    const failed = await appendStaleDraftArchiveAuditLog(
      "/proj",
      [
        {
          timestamp: "2026-12-27T00:00:00Z",
          draftId: "d_2",
          chapterName: "第02章",
          targetKey: "chapter:2",
          previousGateStatus: "unassessed",
          reason: "early_unreviewed_superseded",
          actor: "test",
        },
      ],
      {
        fileExists: async () => true,
        readFile: async () => {
          throw new Error("disk error")
        },
        writeFileAtomic: async () => undefined,
      },
    )
    expect(failed).toBeUndefined()
  })
})
