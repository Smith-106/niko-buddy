// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import type { ChapterDraft } from "../lifecycle-types"
import {
  MEMORY_GAP_READY_DRAFT_THRESHOLD,
  collectReadyDraftGapStats,
  evaluateFormalMemoryGapWarning,
} from "./memory-gap-helpers"

function makeDraft(id: string, chapterName: string, passed: boolean, partial = false): ChapterDraft {
  return {
    id,
    chapterName,
    content: "正文",
    createdAt: 1,
    status: "draft",
    ...(partial ? { partial: true } : {}),
    ...(passed ? { adoptionGate: { status: "passed" } } : {}),
  }
}

describe("memory-gap-helpers", () => {
  it("counts ready drafts from adoption gate and status.json without double counting", () => {
    const stats = collectReadyDraftGapStats(
      [
        { ...makeDraft("d_saved", "第00章", true), status: "saved" },
        makeDraft("d1", "第01章", true),
        makeDraft("d2", "第02章", false),
        makeDraft("d3", "第03章", true, true),
        makeDraft("d4", "第04章", false),
      ],
      {
        external_draft_states: { d2: { draft_status: "ready" } },
        draft: { draft_id: "d4", draft_status: "ready" },
      } as never,
    )
    expect(stats.readyDraftCount).toBe(3)
    expect(stats.readyDraftIds).toEqual(["d1", "d2", "d4"])
    expect(stats.maxReadyChapterNumber).toBe(4)
  })

  it("emits high-priority warning when ready drafts >= 2 and formal memory lags", () => {
    expect(MEMORY_GAP_READY_DRAFT_THRESHOLD).toBe(2)

    expect(
      evaluateFormalMemoryGapWarning({
        readyDraftCount: 1,
        finalChapterCount: 0,
        snapshotCount: 0,
        arcBeatCount: 0,
      }),
    ).toBeNull()

    const zeroFormal = evaluateFormalMemoryGapWarning({
      readyDraftCount: 2,
      finalChapterCount: 0,
      snapshotCount: 0,
      arcBeatCount: 0,
    })
    expect(zeroFormal?.severity).toBe("high")
    expect(zeroFormal?.code).toBe("FORMAL_MEMORY_GAP")
    expect(zeroFormal?.message).toContain("LanceDB")
    expect(zeroFormal?.message).toContain("ChapterSnapshot")
    expect(zeroFormal?.message).toContain("arcBeatCount")

    const caughtUp = evaluateFormalMemoryGapWarning({
      readyDraftCount: 2,
      finalChapterCount: 5,
      snapshotCount: 5,
      arcBeatCount: 4,
      maxReadyChapterNumber: 5,
    })
    expect(caughtUp).toBeNull()

    const arcZero = evaluateFormalMemoryGapWarning({
      readyDraftCount: 2,
      finalChapterCount: 5,
      snapshotCount: 5,
      arcBeatCount: 0,
      maxReadyChapterNumber: 5,
    })
    expect(arcZero?.code).toBe("FORMAL_MEMORY_GAP")

    const nullableGap = evaluateFormalMemoryGapWarning({
      readyDraftCount: 2,
      finalChapterCount: 0,
      snapshotCount: null,
      arcBeatCount: null,
    })
    expect(nullableGap?.message).toContain("未知")

    const snapLag = evaluateFormalMemoryGapWarning({
      readyDraftCount: 2,
      finalChapterCount: 5,
      snapshotCount: 2,
      arcBeatCount: 4,
      maxReadyChapterNumber: 5,
    })
    expect(snapLag?.code).toBe("FORMAL_MEMORY_GAP")

    const chLag = evaluateFormalMemoryGapWarning({
      readyDraftCount: 2,
      finalChapterCount: 4,
      snapshotCount: 4,
      arcBeatCount: 4,
      maxReadyChapterNumber: 6,
    })
    expect(chLag?.code).toBe("FORMAL_MEMORY_GAP")
  })
})
