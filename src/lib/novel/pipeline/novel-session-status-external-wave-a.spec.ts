// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import type { NovelSessionStatus } from "../novel-session-status"
import { createBaseStatus } from "../kernel/novel-status-construction"
import {
  getExternalDraftFuseExtension,
  getExternalDraftReviewHistory,
  grantExternalDraftFuseExtensionWithUpdater,
  markExternalDraftAcceptedInStatusWithUpdater,
  recordArcSettlementWithUpdater,
} from "./novel-session-status-external"
import { mergeConcurrentStatusUpdates } from "./novel-session-status-merge"

function makeStatus(overrides: Partial<NovelSessionStatus> = {}): NovelSessionStatus {
  const base = createBaseStatus(
    { projectPath: "C:/book", conversationId: "c1", userRequest: "u1" },
    "s1",
    "2026-12-01T00:00:00Z",
    "C:/book/.qm-drafts/d1.md",
  )
  return { ...base, ...overrides }
}

const deps = {
  createSessionId: () => "s-new",
  draftArtifactPath: (pp: string, id: string) => `${pp}/.novel/drafts/${id}.md`,
}

describe("novel-session-status Wave A fuse extension & review history", () => {
  it("reads fuse extensions and filters/sorts review history safely", () => {
    expect(getExternalDraftFuseExtension(null, "chapter:1")).toBe(0)
    expect(getExternalDraftFuseExtension(makeStatus({ external_draft_fuse_extensions: { "chapter:1": -1 } }), "chapter:1")).toBe(0)
    expect(getExternalDraftFuseExtension(makeStatus({ external_draft_fuse_extensions: { "chapter:1": 5 } }), "chapter:1")).toBe(5)

    expect(getExternalDraftReviewHistory(null, "chapter:1")).toEqual([])
    const history = getExternalDraftReviewHistory(
      makeStatus({
        external_draft_review_history: {
          "chapter:1": [
            { round: 3, p0Passed: true, overallScore: 8.5, updatedAt: "2026-12-01T00:03:00Z" },
            { round: 1, p0Passed: false, updatedAt: "2026-12-01T00:01:00Z" },
            { round: -1, p0Passed: true, updatedAt: "2026-12-01T00:00:00Z" },
            { round: 2, p0Passed: "bad" as unknown as boolean, updatedAt: "2026-12-01T00:02:00Z" },
          ],
        },
      }),
      "chapter:1",
    )
    expect(history.map((h) => h.round)).toEqual([1, 3])
  })

  it("grants fuse extensions for both missing and existing status with clamping", async () => {
    let current: NovelSessionStatus | null = null
    const updater = async (
      _pp: string,
      mutator: (s: NovelSessionStatus | null) => NovelSessionStatus | null | Promise<NovelSessionStatus | null>,
    ) => {
      current = await mutator(current)
      return current
    }

    const created = await grantExternalDraftFuseExtensionWithUpdater(
      "C:/book",
      "chapter:1",
      99,
      updater,
      deps,
      "2026-12-01T00:00:00Z",
    )
    expect(created?.status).toBe("paused")
    expect(created?.external_draft_fuse_extensions?.["chapter:1"]).toBe(20)

    const updated = await grantExternalDraftFuseExtensionWithUpdater(
      "C:/book",
      "chapter:1",
      0,
      updater,
      deps,
    )
    expect(updated?.external_draft_fuse_extensions?.["chapter:1"]).toBe(21)
  })

  it("merges concurrent fuse extensions and review history deterministically with 20-entry cap", () => {
    const base = makeStatus()
    const latestHistory = Array.from({ length: 22 }, (_, i) => ({
      round: i + 1,
      p0Passed: true,
      overallScore: 7 + i * 0.1,
      updatedAt: `2026-12-01T00:${String(i).padStart(2, "0")}:00Z`,
    }))
    const localHistory = [
      { round: 22, p0Passed: true, overallScore: 9.8, updatedAt: "2026-12-01T01:00:00Z" },
      { round: 10, p0Passed: true, overallScore: 6.0, updatedAt: "2026-12-01T00:01:00Z" },
    ]
    const local = makeStatus({
      updated_at: "2026-12-01T02:00:00Z",
      external_draft_fuse_extensions: { "chapter:1": 5, "chapter:2": 10 },
      external_draft_review_history: { "chapter:1": localHistory, "chapter:2": [] },
    })
    const latest = makeStatus({
      updated_at: "2026-12-01T01:30:00Z",
      external_draft_fuse_extensions: { "chapter:1": 10 },
      external_draft_review_history: { "chapter:1": latestHistory },
    })
    const merged = mergeConcurrentStatusUpdates(base, local, latest)
    expect(merged.external_draft_fuse_extensions).toEqual({ "chapter:1": 10, "chapter:2": 10 })
    expect(merged.external_draft_review_history?.["chapter:1"]).toHaveLength(20)
    expect(merged.external_draft_review_history?.["chapter:1"]?.find((e) => e.round === 22)?.overallScore).toBe(9.8)
    expect(merged.external_draft_review_history?.["chapter:1"]?.find((e) => e.round === 10)?.overallScore).toBeCloseTo(7.9)
    expect(merged.external_draft_review_history?.["chapter:2"]).toBeUndefined()
  })

  it("Wave A Batch 3: covers markExternalDraftAccepted (null & active chat mismatch) and recordArcSettlement existing", async () => {
    const updater = async (
      _pp: string,
      mutator: (s: NovelSessionStatus | null) => NovelSessionStatus | null | Promise<NovelSessionStatus | null>,
      initial: NovelSessionStatus | null = null,
    ) => mutator(initial)

    // 1. existing === null 初始化采纳态（含带与不带 chapterNumber/draftId）
    const initAccepted = await markExternalDraftAcceptedInStatusWithUpdater(
      {
        projectPath: "C:/book",
        formalChapterPath: "C:/book/chapters/001.md",
      },
      (pp, m) => updater(pp, m, null),
      deps,
    )
    expect(initAccepted?.status).toBe("completed")
    expect(initAccepted?.draft.draft_id).toBe("external-draft")

    const initAcceptedWithCh = await markExternalDraftAcceptedInStatusWithUpdater(
      {
        projectPath: "C:/book",
        formalChapterPath: "C:/book/chapters/002.md",
        chapterNumber: 2,
      },
      (pp, m) => updater(pp, m, null),
      deps,
    )
    expect(initAcceptedWithCh?.draft.draft_id).toBe("chapter-2")

    // 2. activeChat 且 draftId 不匹配时保留原会话状态仅同步外部记录
    const activeChat = makeStatus({
      status: "running",
      draft: {
        draft_id: "d-other",
        file_path: "C:/book/.novel/drafts/d-other.md",
        draft_status: "ready",
        checkpoint_stage: "after_review",
        updated_at: "2026-12-01T00:00:00Z",
      },
    })
    const activeRes = await markExternalDraftAcceptedInStatusWithUpdater(
      {
        projectPath: "C:/book",
        formalChapterPath: "C:/book/chapters/003.md",
        chapterNumber: 3,
        draftId: "d-ext",
      },
      (pp, m) => updater(pp, m, activeChat),
      deps,
    )
    expect(activeRes?.status).toBe("running")
    expect(activeRes?.draft.draft_id).toBe("d-other")

    // 3. recordArcSettlementWithUpdater existing !== null 且 bookCompleted: true
    const settled = await recordArcSettlementWithUpdater(
      {
        projectPath: "C:/book",
        settlementKey: "arc:1",
        arcReview: true,
        bookCompleted: true,
      },
      (pp, m) => updater(pp, m, makeStatus({ status: "completed" })),
      deps,
    )
    expect(settled?.book_completed).toBe(true)
    expect(settled?.arc_settlement_completed?.["arc:1"]?.arc_review).toBe(true)
  })
})
