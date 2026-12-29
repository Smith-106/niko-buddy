// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"

const mockFiles = new Map<string, string>()
let forceReadError: Error | null = null

vi.mock("@/commands/fs", () => ({
  createDirectory: vi.fn(async () => undefined),
  readFile: vi.fn(async (filePath: string) => {
    if (forceReadError) throw forceReadError
    const val = mockFiles.get(filePath)
    if (val === undefined) {
      const err = new Error(`ENOENT: no such file or directory, open '${filePath}'`) as Error & { code: string }
      err.code = "ENOENT"
      throw err
    }
    return val
  }),
  writeFileAtomic: vi.fn(async (filePath: string, content: string) => {
    mockFiles.set(filePath, content)
  }),
}))

import {
  attachUnitDraft,
  batchUnitsFilePath,
  createBatchUnit,
  evaluateUnitGate,
  finalizeBatchUnit,
  getBatchUnitState,
  listBatchUnits,
  recordUnitBlindReviewScorecard,
  submitUnitForBlindReview,
  validateBlindReviewScorecard,
  type BatchUnitRecord,
} from "./batch-unit-orchestrator"

const PROJECT = "/tmp/batch-unit-project"
const SHA_1 = "1".repeat(64)
const SHA_2 = "2".repeat(64)
const SHA_3 = "3".repeat(64)
const SHA_1_V2 = "a".repeat(64)
const SNAP_SHA = "f".repeat(64)

function buildValidScorecard(unit: BatchUnitRecord, overrides: Record<string, unknown> = {}) {
  return {
    reviewerId: "blind-reviewer-alpha",
    reviewerRole: "blind_reviewer",
    reviewerSessionId: "sess-reviewer-99",
    writerId: unit.writerId,
    blindIsolated: true,
    chapters: unit.chapters.map((ch) => ({
      chapterNumber: ch.chapterNumber,
      draftId: ch.draftId!,
      bodySha256: ch.bodySha256!,
      dimensions: {
        pacing: 9.6,
        voice: 9.5,
        tension: 9.5,
        continuity: 9.6,
        character: 9.5,
        hook: 9.3,
      },
      averageScore: 9.5,
    })),
    unitAverageScore: 9.5,
    p0Issues: [],
    p1Issues: [],
    soulQuestions: { passed: 3, total: 3, notes: ["ok", "ok", "ok"] },
    verdict: "pass",
    summary: "三章节奏扎实，无连续性断层。",
    ...overrides,
  }
}

async function prepareThreeChapterUnitReadyForBlindReview() {
  const unit = await createBatchUnit(PROJECT, {
    unitId: "unit-ch076-078",
    startChapter: 76,
    writerId: "writer-main",
    writerSessionId: "sess-writer-01",
    policy: { minAverageScore: 9.5, minDimensionScore: 9.0 },
    nowMs: 1_000,
  })
  const specs = [
    { ch: 76, draftId: "draft-ch076-r1", sha: SHA_1 },
    { ch: 77, draftId: "draft-ch077-r1", sha: SHA_2 },
    { ch: 78, draftId: "draft-ch078-r1", sha: SHA_3 },
  ]
  for (const s of specs) {
    await attachUnitDraft(PROJECT, {
      unitId: unit.unitId,
      chapterNumber: s.ch,
      draftId: s.draftId,
      bodySha256: s.sha,
      mechanicalGate: { passed: true, p0Count: 0, p1Count: 0 },
      nowMs: 2_000,
    })
  }
  const sub = await submitUnitForBlindReview(PROJECT, { unitId: unit.unitId, nowMs: 3_000 })
  expect(sub.submitted).toBe(true)
  return sub.unit
}

describe("batch-unit-orchestrator", () => {
  beforeEach(() => {
    mockFiles.clear()
    forceReadError = null
  })

  it("enforces default 3-chapter unit bounds, 1..5 cap, contiguous chapters, and no active overlap", async () => {
    const u1 = await createBatchUnit(PROJECT, {
      startChapter: 10,
      writerId: "writer-1",
      nowMs: 1_000,
    })
    expect(u1.chapterNumbers).toEqual([10, 11, 12])
    expect(u1.status).toBe("planned")
    expect(u1.chapters.map((c) => c.stage)).toEqual(["planned", "planned", "planned"])

    // Rejects >5 chapters and non-contiguous arrays
    await expect(
      createBatchUnit(PROJECT, { startChapter: 20, unitSize: 6, writerId: "writer-1" }),
    ).rejects.toThrow(/Invalid unitSize/)
    await expect(
      createBatchUnit(PROJECT, { chapterNumbers: [20, 22, 23], writerId: "writer-1" }),
    ).rejects.toThrow(/strictly sequential and contiguous/)

    // Rejects overlapping active chapter
    await expect(
      createBatchUnit(PROJECT, { startChapter: 12, unitSize: 2, writerId: "writer-1" }),
    ).rejects.toThrow(/BATCH_UNIT_CHAPTER_OVERLAP/)

    // Archiving u1 frees chapters [10, 11, 12]
    const archived = await finalizeBatchUnit(PROJECT, {
      unitId: u1.unitId,
      outcome: "archive",
      reason: "superseded",
      nowMs: 2_000,
    })
    expect(archived.finalized).toBe(true)
    expect(archived.unit.status).toBe("archived")

    const u2 = await createBatchUnit(PROJECT, {
      chapterNumbers: [10, 11, 12, 13, 14],
      writerId: "writer-2",
      nowMs: 3_000,
    })
    expect(u2.chapterNumbers).toEqual([10, 11, 12, 13, 14])
  })

  it("falls back to empty store on ENOENT, but fails closed on corrupt JSON or EACCES", async () => {
    expect(await listBatchUnits(PROJECT)).toEqual([])
    expect(await getBatchUnitState(PROJECT, "unit-missing")).toBeNull()

    const storePath = batchUnitsFilePath(PROJECT)
    mockFiles.set(storePath, "{corrupt json")
    await expect(listBatchUnits(PROJECT)).rejects.toThrow(/Corrupt \.novel\/batch-units\.json/)

    mockFiles.set(storePath, "   ")
    await expect(listBatchUnits(PROJECT)).rejects.toThrow(/Corrupt \.novel\/batch-units\.json/)

    mockFiles.delete(storePath)
    forceReadError = new Error("EACCES: permission denied")
    await expect(listBatchUnits(PROJECT)).rejects.toThrow(/Failed to read \.novel\/batch-units\.json/)
  })

  it("requires all chapters bound with passing mechanical gate before blind_review", async () => {
    const u = await createBatchUnit(PROJECT, {
      unitId: "unit-prereq",
      startChapter: 1,
      unitSize: 2,
      writerId: "writer-1",
      nowMs: 1_000,
    })
    await attachUnitDraft(PROJECT, {
      unitId: u.unitId,
      chapterNumber: 1,
      draftId: "draft-ch01-r1",
      bodySha256: SHA_1,
      mechanicalGate: { passed: true, p0Count: 1, p1Count: 0, blockingGate: "consistency" },
      nowMs: 2_000,
    })
    const sub1 = await submitUnitForBlindReview(PROJECT, { unitId: u.unitId, nowMs: 3_000 })
    expect(sub1.submitted).toBe(false)
    expect(sub1.blockingReasons.some((r) => r.includes("p0=1"))).toBe(true)
    expect(sub1.blockingReasons.some((r) => r.includes("第 2 章"))).toBe(true)
    expect(sub1.unit.status).toBe("drafting")
  })

  it("enforces structured blind-review JSON scorecard hard gate (isolation, P0=0, thresholds, soul questions, anti-tamper)", async () => {
    const unit = await prepareThreeChapterUnitReadyForBlindReview()

    // 1. Malformed JSON fails closed
    const badJson = validateBlindReviewScorecard("{not valid", {
      expectedWriterId: unit.writerId,
      writerSessionId: unit.writerSessionId,
      chapters: unit.chapters,
      policy: unit.policy,
    })
    expect(badJson.valid).toBe(false)
    expect(badJson.passed).toBe(false)
    expect(badJson.failureCodes).toContain("SCORECARD_MALFORMED_JSON")

    // 2. Self-review & broken blind isolation fail closed
    const selfReview = validateBlindReviewScorecard(
      buildValidScorecard(unit, {
        reviewerId: "writer-main",
        reviewerSessionId: "sess-writer-01",
        blindIsolated: false,
      }),
      {
        expectedWriterId: unit.writerId,
        writerSessionId: unit.writerSessionId,
        chapters: unit.chapters,
        policy: unit.policy,
      },
    )
    expect(selfReview.passed).toBe(false)
    expect(selfReview.failureCodes).toContain("WRITER_REVIEWER_SELF_REVIEW")
    expect(selfReview.failureCodes).toContain("SAME_SESSION_SELF_REVIEW")
    expect(selfReview.failureCodes).toContain("BLIND_ISOLATION_VIOLATED")

    // 3. P0 issue, single dimension < 9.0, soulQuestions < 3/3, tampered average all fail closed
    const failingCard = buildValidScorecard(unit, {
      p0Issues: [{ chapterNumber: 76, code: "SEAM_BREAK", message: "伤势凭空消失" }],
      soulQuestions: { passed: 2, total: 3 },
      unitAverageScore: 9.9,
      chapters: unit.chapters.map((ch, idx) => ({
        chapterNumber: ch.chapterNumber,
        draftId: ch.draftId!,
        bodySha256: ch.bodySha256!,
        dimensions: {
          pacing: idx === 0 ? 8.5 : 9.6,
          voice: 9.5,
          tension: 9.5,
        },
      })),
    })
    const recFail = await recordUnitBlindReviewScorecard(PROJECT, {
      unitId: unit.unitId,
      scorecardJson: JSON.stringify(failingCard),
      nowMs: 4_000,
    })
    expect(recFail.recorded).toBe(true)
    expect(recFail.passed).toBe(false)
    expect(recFail.validation.failureCodes).toEqual(
      expect.arrayContaining([
        "P0_ISSUES_PRESENT",
        "DIMENSION_BELOW_THRESHOLD",
        "SOUL_QUESTIONS_FAILED",
        "UNIT_AVERAGE_MISMATCH",
      ]),
    )
    // Unit automatically returns to drafting for rework!
    expect(recFail.unit.status).toBe("drafting")
    expect(recFail.unit.reviewHistory).toHaveLength(1)
  })

  it("runs full happy path: draft -> blind_review -> gated -> human-authorized commit + obsolete draft tracking", async () => {
    const unit = await prepareThreeChapterUnitReadyForBlindReview()

    // Patch chapter 76 before review completes -> demotes to drafting, records old draft in archivedDraftIds
    const patched = await attachUnitDraft(PROJECT, {
      unitId: unit.unitId,
      chapterNumber: 76,
      draftId: "draft-ch076-r2",
      bodySha256: SHA_1_V2,
      markPatched: true,
      mechanicalGate: { passed: true, p0Count: 0, p1Count: 0 },
      snapshotStaged: { staged: true, snapshotSha256: SNAP_SHA },
      nowMs: 4_500,
    })
    expect(patched.status).toBe("drafting")
    expect(patched.chapters[0]?.archivedDraftIds).toEqual(["draft-ch076-r1"])
    expect(patched.chapters[0]?.revisionRound).toBe(2)

    // Resubmit for blind review
    const resub = await submitUnitForBlindReview(PROJECT, { unitId: unit.unitId, nowMs: 5_000 })
    expect(resub.submitted).toBe(true)
    expect(resub.blindReviewBundle?.chapters[0]?.draftId).toBe("draft-ch076-r2")

    // Record passing blind-review scorecard
    const recPass = await recordUnitBlindReviewScorecard(PROJECT, {
      unitId: unit.unitId,
      scorecard: buildValidScorecard(resub.unit),
      nowMs: 6_000,
    })
    expect(recPass.passed).toBe(true)
    expect(recPass.unit.chapters[1]?.stage).toBe("blind_reviewed")

    // Cannot commit before evaluateUnitGate
    const earlyCommit = await finalizeBatchUnit(PROJECT, {
      unitId: unit.unitId,
      outcome: "commit",
      humanAcceptAuthorized: true,
      nowMs: 6_500,
    })
    expect(earlyCommit.finalized).toBe(false)
    expect(earlyCommit.code).toBe("GATE_NOT_PASSED")

    // Evaluate gate -> promotes to gated
    const gate = await evaluateUnitGate(PROJECT, { unitId: unit.unitId, nowMs: 7_000 })
    expect(gate.passed).toBe(true)
    expect(gate.readyToCommit).toBe(true)
    expect(gate.unit.status).toBe("gated")

    // Without humanAcceptAuthorized -> blocked by Draft-first requiresHumanAccept
    const noHuman = await finalizeBatchUnit(PROJECT, {
      unitId: unit.unitId,
      outcome: "commit",
      nowMs: 7_500,
    })
    expect(noHuman.finalized).toBe(false)
    expect(noHuman.code).toBe("HUMAN_ACCEPT_REQUIRED")
    expect(noHuman.requiresHumanAccept).toBe(true)

    // Executor failure with rollbackToGatedOnError preserves gated state
    const failedRollback = await finalizeBatchUnit(PROJECT, {
      unitId: unit.unitId,
      outcome: "commit",
      humanAcceptAuthorized: true,
      rollbackToGatedOnError: true,
      executor: async () => {
        throw new Error("snapshot commit transient IO error")
      },
      nowMs: 7_800,
    })
    expect(failedRollback.finalized).toBe(false)
    expect(failedRollback.code).toBe("COMMIT_EXECUTION_FAILED")
    expect(failedRollback.rolledBackToGated).toBe(true)
    expect(failedRollback.unit.status).toBe("gated")

    // Successful commit with executor receipt
    const committed = await finalizeBatchUnit(PROJECT, {
      unitId: unit.unitId,
      outcome: "commit",
      humanAcceptAuthorized: true,
      executor: async (ctx) => ({
        acceptedCount: ctx.chaptersToCommit.length,
        archivedDrafts: ctx.obsoleteDraftIds,
      }),
      nowMs: 8_000,
    })
    expect(committed.finalized).toBe(true)
    expect(committed.code).toBe("COMMITTED")
    expect(committed.obsoleteDraftIds).toEqual(["draft-ch076-r1"])
    expect(committed.executionReceipt).toEqual({
      acceptedCount: 3,
      archivedDrafts: ["draft-ch076-r1"],
    })
    expect(committed.unit.status).toBe("committed")
    expect(committed.unit.chapters.every((c) => c.stage === "accepted")).toBe(true)

    // Committed unit is immutable
    await expect(
      finalizeBatchUnit(PROJECT, { unitId: unit.unitId, outcome: "archive" }),
    ).rejects.toThrow(/BATCH_UNIT_IMMUTABLE/)
  })

  it("rejects stale scorecard on evaluateUnitGate if draft was modified after review, and filters listBatchUnits", async () => {
    const unit = await prepareThreeChapterUnitReadyForBlindReview()
    const rec = await recordUnitBlindReviewScorecard(PROJECT, {
      unitId: unit.unitId,
      scorecard: buildValidScorecard(unit),
      nowMs: 5_000,
    })
    expect(rec.passed).toBe(true)

    // Modify draft after review
    await attachUnitDraft(PROJECT, {
      unitId: unit.unitId,
      chapterNumber: 76,
      draftId: "draft-ch076-r2",
      bodySha256: SHA_1_V2,
      mechanicalGate: { passed: true, p0Count: 0, p1Count: 0 },
      nowMs: 5_500,
    })

    const gate = await evaluateUnitGate(PROJECT, { unitId: unit.unitId, nowMs: 6_000 })
    expect(gate.passed).toBe(false)
    expect(gate.blockingReasons.some((r) => r.includes("盲审评分卡与当前草稿版本不一致"))).toBe(true)

    // Mark failed requires non-empty reason
    await expect(
      finalizeBatchUnit(PROJECT, { unitId: unit.unitId, outcome: "fail" }),
    ).rejects.toThrow(/必须提供非空 reason/)
    const failed = await finalizeBatchUnit(PROJECT, {
      unitId: unit.unitId,
      outcome: "fail",
      reason: "author reset unit",
      nowMs: 7_000,
    })
    expect(failed.finalized).toBe(true)
    expect(failed.unit.status).toBe("failed")

    const activeOnly = await listBatchUnits(PROJECT, { includeTerminal: false })
    expect(activeOnly).toEqual([])
    const failedOnly = await listBatchUnits(PROJECT, { status: "failed" })
    expect(failedOnly).toHaveLength(1)
  })

  it("#191.5 rejects forged blindIsolated without distinct reviewerSessionId and enforces trustedReviewerSessionId", async () => {
    const unit = await prepareThreeChapterUnitReadyForBlindReview()

    // 1. Omitting reviewerSessionId while unit has writerSessionId cannot bypass via blindIsolated: true
    const omittedSession = validateBlindReviewScorecard(
      buildValidScorecard(unit, { reviewerSessionId: undefined, blindIsolated: true }),
      { expectedWriterId: unit.writerId, writerSessionId: unit.writerSessionId, chapters: unit.chapters, policy: unit.policy },
    )
    expect(omittedSession.passed).toBe(false)
    expect(omittedSession.failureCodes).toEqual(
      expect.arrayContaining(["MISSING_REVIEWER_SESSION_ID", "BLIND_ISOLATION_VIOLATED"]),
    )

    // 2. Server-provided trustedReviewerSessionId catches spoofed client reviewerSessionId mismatch
    const spoofedSession = validateBlindReviewScorecard(
      buildValidScorecard(unit, { reviewerSessionId: "sess-fake-99", blindIsolated: true }),
      {
        expectedWriterId: unit.writerId,
        writerSessionId: unit.writerSessionId,
        trustedReviewerSessionId: "sess-writer-01",
        chapters: unit.chapters,
        policy: unit.policy,
      },
    )
    expect(spoofedSession.passed).toBe(false)
    expect(spoofedSession.failureCodes).toEqual(
      expect.arrayContaining(["REVIEWER_SESSION_MISMATCH", "SAME_SESSION_SELF_REVIEW", "BLIND_ISOLATION_VIOLATED"]),
    )

    // 3. Distinct trustedReviewerSessionId supplies verified isolation even if client omitted reviewerSessionId
    const serverVerified = await recordUnitBlindReviewScorecard(PROJECT, {
      unitId: unit.unitId,
      scorecard: buildValidScorecard(unit, { reviewerSessionId: undefined, blindIsolated: true }),
      trustedReviewerSessionId: "sess-reviewer-server-02",
      nowMs: 6_000,
    })
    expect(serverVerified.passed).toBe(true)
    expect(serverVerified.validation.normalizedScorecard?.reviewerSessionId).toBe("sess-reviewer-server-02")
  })
})
