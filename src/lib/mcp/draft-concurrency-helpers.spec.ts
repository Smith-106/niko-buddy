// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import type { ChapterDraft } from "@/lib/novel/control-plane"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
import {
  assessChapterWriteConcurrency,
  assessDraftPatchConcurrency,
  assessWorkflowNextConcurrency,
  normalizeOptionalExpectedSha256,
} from "./draft-concurrency-helpers"

function makeDraft(overrides: Partial<ChapterDraft> & { id: string; createdAt: number }): ChapterDraft {
  return {
    chapterName: "第01章",
    content: `正文-${overrides.id}`,
    status: "draft",
    ...overrides,
  }
}

describe("draft-concurrency-helpers", () => {
  it("normalizes optional expectedSha256 and rejects malformed values", () => {
    expect(normalizeOptionalExpectedSha256(undefined, "chapter.write")).toBeUndefined()
    expect(normalizeOptionalExpectedSha256("  ", "chapter.write")).toBeUndefined()
    const validUpper = "A".repeat(64)
    expect(normalizeOptionalExpectedSha256(validUpper, "chapter.write")).toBe("a".repeat(64))
    expect(() => normalizeOptionalExpectedSha256("not-sha", "chapter.write")).toThrow(/DRAFT_SHA256_INVALID/)
    expect(() => normalizeOptionalExpectedSha256(123, "chapter.write")).toThrow(/DRAFT_SHA256_INVALID/)
  })

  it("handles chapter.write optimistic lock conflict, recent sibling warning, and matching lock", async () => {
    const now = 1_700_000_000_000
    const d1 = makeDraft({ id: "d1", createdAt: now - 60_000, content: "最新正文" })
    const sha1 = await computeCheckpointDigest(d1.content)

    const empty = await assessChapterWriteConcurrency({
      projectPath: "/proj",
      targetKey: "chapter:1",
      drafts: undefined as never,
      nowMs: now,
    })
    expect(empty.conflictError).toBeNull()
    expect(empty.warning).toBeNull()
    expect(empty.activeDraftCount).toBe(0)

    const conflict = await assessChapterWriteConcurrency({
      projectPath: "/proj",
      targetKey: "chapter:1",
      drafts: [d1],
      expectedSha256: "b".repeat(64),
      nowMs: now,
    })
    expect(conflict.conflictError).toMatch(/DRAFT_CONCURRENT_WRITE_CONFLICT/)
    expect(conflict.latestBodySha256).toBe(sha1)

    const recentWarn = await assessChapterWriteConcurrency({
      projectPath: "/proj",
      targetKey: "chapter:1",
      drafts: [d1],
      nowMs: now,
    })
    expect(recentWarn.conflictError).toBeNull()
    expect(recentWarn.warning?.code).toBe("RECENT_SIBLING_OVERWRITE_RISK")

    const matchSingle = await assessChapterWriteConcurrency({
      projectPath: "/proj",
      targetKey: "chapter:1",
      drafts: [d1],
      expectedSha256: sha1,
      nowMs: now,
    })
    expect(matchSingle.conflictError).toBeNull()
    expect(matchSingle.warning).toBeNull()

    const matchMulti = await assessChapterWriteConcurrency({
      projectPath: "/proj",
      targetKey: "chapter:1",
      drafts: [d1, makeDraft({ id: "d0", createdAt: now - 15 * 60 * 1000 - 10_000 })],
      expectedSha256: sha1,
      nowMs: now,
    })
    expect(matchMulti.warning?.code).toBe("CONCURRENT_ACTIVE_DRAFTS")
  })

  it("detects stale base draft in draft.patch and concurrent drafts in workflow.next", async () => {
    const now = 1_700_000_000_000
    const oldDraft = makeDraft({ id: "d_old", createdAt: now - 120_000 })
    const newDraft = makeDraft({ id: "d_new", createdAt: now - 10_000 })

    expect(
      await assessDraftPatchConcurrency({
        projectPath: "/proj",
        targetKey: "chapter:1",
        parent: oldDraft,
        drafts: [oldDraft],
        nowMs: now,
      }),
    ).toBeNull()

    const stale = await assessDraftPatchConcurrency({
      projectPath: "/proj",
      targetKey: "chapter:1",
      parent: oldDraft,
      drafts: [oldDraft, newDraft],
      nowMs: now,
    })
    expect(stale?.code).toBe("STALE_BASE_DRAFT")
    expect(stale?.latestDraftId).toBe("d_new")

    const wfNone = await assessWorkflowNextConcurrency({
      projectPath: "/proj",
      activeDraft: undefined,
      activeDrafts: [],
      nowMs: now,
    })
    expect(wfNone.sameChapterActiveDraftCount).toBe(0)

    const wfSingle = await assessWorkflowNextConcurrency({
      projectPath: "/proj",
      activeDraft: oldDraft,
      activeDrafts: [oldDraft],
      nowMs: now,
    })
    expect(wfSingle.sameChapterActiveDraftCount).toBe(1)
    expect(wfSingle.concurrencyWarning).toBeNull()

    const wfSingleMissingList = await assessWorkflowNextConcurrency({
      projectPath: "/proj",
      activeDraft: oldDraft,
      activeDrafts: [],
      nowMs: now,
    })
    expect(wfSingleMissingList.sameChapterActiveDraftCount).toBe(1)
    expect(wfSingleMissingList.concurrencyWarning).toBeNull()

    const wfMulti = await assessWorkflowNextConcurrency({
      projectPath: "/proj",
      activeDraft: oldDraft,
      activeDrafts: [oldDraft, newDraft],
      nowMs: now,
    })
    expect(wfMulti.sameChapterActiveDraftCount).toBe(2)
    expect(wfMulti.concurrencyWarning?.code).toBe("RECENT_SIBLING_OVERWRITE_RISK")

    const oldSibling = makeDraft({ id: "d_ancient", createdAt: now - 30 * 60 * 1000 })
    const oldLatest = makeDraft({ id: "d_old_latest", createdAt: now - 20 * 60 * 1000 })
    expect(
      await assessDraftPatchConcurrency({
        projectPath: "/proj",
        targetKey: "chapter:1",
        parent: oldLatest,
        drafts: [oldSibling, oldLatest],
        nowMs: now,
      }),
    ).toBeNull()

    const latestPatchWarn = await assessDraftPatchConcurrency({
      projectPath: "/proj",
      targetKey: "chapter:1",
      parent: newDraft,
      drafts: [oldDraft, newDraft],
      nowMs: now,
    })
    expect(latestPatchWarn?.code).toBe("RECENT_SIBLING_OVERWRITE_RISK")

    const wfLatestOld = await assessWorkflowNextConcurrency({
      projectPath: "/proj",
      activeDraft: oldLatest,
      activeDrafts: [oldSibling, oldLatest],
      nowMs: now,
    })
    expect(wfLatestOld.concurrencyWarning?.code).toBe("CONCURRENT_ACTIVE_DRAFTS")
  })
})
