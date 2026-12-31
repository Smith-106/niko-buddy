// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"

const mockFiles = new Map<string, string>()
let forceReadError: unknown = null
let mockIsTauriValue = false

vi.mock("@/commands/fs", () => ({
  createDirectory: vi.fn(async () => undefined),
  readFile: vi.fn(async (filePath: string) => {
    if (forceReadError !== null) throw forceReadError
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

vi.mock("@/lib/platform", () => ({
  isTauri: vi.fn(() => mockIsTauriValue),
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
  type BatchUnitGatePolicy,
  type BatchUnitRecord,
} from "./batch-unit-orchestrator"

const PROJECT = "/tmp/batch-unit-cov-project"
const SHA_1 = "1".repeat(64)
const SHA_2 = "2".repeat(64)
const SHA_1_UPPER = "A".repeat(64)
const SHA_1_LOWER = "a".repeat(64)
const SNAP_SHA_UPPER = "B".repeat(64)
const SNAP_SHA_LOWER = "b".repeat(64)

const BASE_POLICY: BatchUnitGatePolicy = {
  minAverageScore: 9.0,
  minDimensionScore: 8.5,
  maxP0Issues: 0,
  maxP1Issues: 2,
  requireSoulQuestions: true,
  minSoulQuestionsPassed: 3,
  requireSnapshotStaged: false,
  requiresHumanAccept: true,
}

function makeCard(
  chapters: Array<{ chapterNumber: number; draftId: string; bodySha256: string }>,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    reviewerId: "reviewer-cold-01",
    reviewerRole: "blind_reviewer",
    reviewerSessionId: "sess-rev-01",
    writerId: "writer-01",
    writerModel: "claude-sonnet-4",
    reviewerModel: "gpt-4.1",
    blindIsolated: true,
    chapters: chapters.map((c) => ({
      chapterNumber: c.chapterNumber,
      draftId: c.draftId,
      bodySha256: c.bodySha256,
      dimensions: { pacing: 9.4, voice: 9.2, tension: 9.3 },
      averageScore: 9.3,
    })),
    unitAverageScore: 9.3,
    p0Issues: [],
    p1Issues: [],
    soulQuestions: { passed: 3, total: 3, notes: ["清晰", "有力", "留钩"] },
    verdict: "pass",
    summary: "整体合格",
    ...overrides,
  }
}

async function createAndSubmitTwoChapterUnit(
  unitId = "unit-cov-01",
  policyOverrides: Partial<Omit<BatchUnitGatePolicy, "maxP0Issues">> = {},
): Promise<BatchUnitRecord> {
  await createBatchUnit(PROJECT, {
    unitId,
    title: "  卷一前两章  ",
    chapterNumbers: [1, 2],
    startChapter: 1,
    unitSize: 2,
    writerId: "writer-01",
    writerSessionId: "sess-writer-01",
    writerModel: "claude-sonnet-4",
    policy: {
      minAverageScore: 9.0,
      minDimensionScore: 8.5,
      maxP1Issues: 2,
      requireSoulQuestions: true,
      minSoulQuestionsPassed: 3,
      requireSnapshotStaged: false,
      requiresHumanAccept: true,
      ...policyOverrides,
    },
    nowMs: 1_000.8,
  })
  await attachUnitDraft(PROJECT, {
    unitId,
    chapterNumber: 1,
    draftId: "draft-1-r1",
    bodySha256: SHA_1,
    mechanicalGate: { passed: true, p0Count: 0, p1Count: 0 },
    nowMs: 2_000,
  })
  await attachUnitDraft(PROJECT, {
    unitId,
    chapterNumber: 2,
    draftId: "draft-2-r1",
    bodySha256: SHA_2,
    mechanicalGate: { passed: true, p0Count: 0, p1Count: 0 },
    nowMs: 2_100,
  })
  const sub = await submitUnitForBlindReview(PROJECT, { unitId, nowMs: 3_000 })
  expect(sub.submitted).toBe(true)
  return sub.unit
}

describe("batch-unit-orchestrator coverage", () => {
  beforeEach(() => {
    mockFiles.clear()
    forceReadError = null
    mockIsTauriValue = false
  })

  it("validates projectPath, nowMs, actor ids, titles, unitIds, policies, and chapter ranges", async () => {
    expect(() => batchUnitsFilePath("   ")).toThrow(/Invalid projectPath/)
    expect(() => batchUnitsFilePath(123 as unknown as string)).toThrow(/Invalid projectPath/)
    expect(batchUnitsFilePath("/tmp/demo///")).toBe("/tmp/demo/.novel/batch-units.json")

    await expect(
      createBatchUnit(PROJECT, { startChapter: 1, writerId: "w1", nowMs: -1 }),
    ).rejects.toThrow(/Invalid nowMs/)
    await expect(
      createBatchUnit(PROJECT, { startChapter: 1, writerId: "w1", nowMs: Number.NaN }),
    ).rejects.toThrow(/Invalid nowMs/)

    await expect(
      createBatchUnit(PROJECT, { startChapter: 1, writerId: 42 as unknown as string }),
    ).rejects.toThrow(/Invalid writerId: must be a non-empty string/)
    await expect(
      createBatchUnit(PROJECT, { startChapter: 1, writerId: "   " }),
    ).rejects.toThrow(/Invalid writerId: must be 1..=128/)
    await expect(
      createBatchUnit(PROJECT, { startChapter: 1, writerId: `bad${String.fromCharCode(7)}id` }),
    ).rejects.toThrow(/Invalid writerId/)
    await expect(
      createBatchUnit(PROJECT, { startChapter: 1, writerId: "w1", writerSessionId: "a".repeat(129) }),
    ).rejects.toThrow(/Invalid writerSessionId/)

    await expect(
      createBatchUnit(PROJECT, { startChapter: 1, writerId: "w1", title: 99 as unknown as string }),
    ).rejects.toThrow(/Invalid title: must be a string/)
    await expect(
      createBatchUnit(PROJECT, { startChapter: 1, writerId: "w1", title: "x".repeat(201) }),
    ).rejects.toThrow(/Invalid title: must be 1..=200/)
    await expect(
      createBatchUnit(PROJECT, { startChapter: 1, writerId: "w1", title: `a${String.fromCharCode(10)}b` }),
    ).rejects.toThrow(/Invalid title/)

    await expect(
      createBatchUnit(PROJECT, { startChapter: 1, writerId: "w1", unitId: "a" }),
    ).rejects.toThrow(/Invalid unitId/)
    await expect(
      createBatchUnit(PROJECT, { startChapter: 1, writerId: "w1", unitId: "bad/id" }),
    ).rejects.toThrow(/Invalid unitId/)

    await expect(
      createBatchUnit(PROJECT, { startChapter: 0, writerId: "w1" }),
    ).rejects.toThrow(/Invalid startChapter/)
    await expect(
      createBatchUnit(PROJECT, { startChapter: 100_001, writerId: "w1" }),
    ).rejects.toThrow(/Invalid startChapter/)
    await expect(
      createBatchUnit(PROJECT, { chapterNumbers: [], writerId: "w1" }),
    ).rejects.toThrow(/Invalid chapterNumbers: must contain/)
    await expect(
      createBatchUnit(PROJECT, { chapterNumbers: [0, 1], writerId: "w1" }),
    ).rejects.toThrow(/Invalid chapterNumbers\[0\]/)
    await expect(
      createBatchUnit(PROJECT, { chapterNumbers: [1, 2], startChapter: 2, writerId: "w1" }),
    ).rejects.toThrow(/Conflicting startChapter/)
    await expect(
      createBatchUnit(PROJECT, { chapterNumbers: [1, 2], unitSize: 3, writerId: "w1" }),
    ).rejects.toThrow(/Conflicting unitSize/)

    await expect(
      createBatchUnit(PROJECT, { startChapter: 1, writerId: "w1", policy: { minAverageScore: 11 } }),
    ).rejects.toThrow(/Invalid policy\.minAverageScore/)
    await expect(
      createBatchUnit(PROJECT, { startChapter: 1, writerId: "w1", policy: { minDimensionScore: -0.1 } }),
    ).rejects.toThrow(/Invalid policy\.minDimensionScore/)
    await expect(
      createBatchUnit(PROJECT, { startChapter: 1, writerId: "w1", policy: { maxP1Issues: 101 } }),
    ).rejects.toThrow(/Invalid policy\.maxP1Issues/)
    await expect(
      createBatchUnit(PROJECT, { startChapter: 1, writerId: "w1", policy: { minSoulQuestionsPassed: 1.5 } }),
    ).rejects.toThrow(/Invalid policy\.minSoulQuestionsPassed/)

    // Valid creation with blank title (normalized to undefined), default nowMs, and requireHeterogeneousModel
    const created = await createBatchUnit(PROJECT, {
      unitId: "unit-valid-opts",
      title: "   ",
      startChapter: 5,
      unitSize: 1,
      writerId: "  writer-opts  ",
      policy: {
        minAverageScore: 8.756,
        minDimensionScore: 8.123,
        maxP1Issues: 1,
        requireSoulQuestions: false,
        minSoulQuestionsPassed: 0,
        requireSnapshotStaged: true,
        requiresHumanAccept: false,
        requireHeterogeneousModel: true,
      },
    })
    expect(created.title).toBeUndefined()
    expect(created.writerId).toBe("writer-opts")
    expect(created.policy.minAverageScore).toBe(8.76)
    expect(created.policy.minDimensionScore).toBe(8.12)
    expect(created.policy.requireHeterogeneousModel).toBe(true)

    // Duplicate unitId rejected
    await expect(
      createBatchUnit(PROJECT, { unitId: "unit-valid-opts", startChapter: 20, writerId: "writer-opts" }),
    ).rejects.toThrow(/BATCH_UNIT_EXISTS/)
  })

  it("handles missing-file, NotFound, Tauri-unavailable fallbacks and fail-closed corrupt store variants", async () => {
    const storePath = batchUnitsFilePath(PROJECT)

    // NotFound without IO error degrades to empty store
    forceReadError = new Error("NotFound: missing store")
    expect(await listBatchUnits(PROJECT)).toEqual([])

    // NotFound combined with EACCES must fail-closed
    forceReadError = new Error("NotFound EACCES denied")
    await expect(listBatchUnits(PROJECT)).rejects.toThrow(/Failed to read/)

    // SyntaxError from readFile must fail-closed
    forceReadError = new SyntaxError("unexpected stream syntax")
    await expect(listBatchUnits(PROJECT)).rejects.toThrow(/Failed to read/)

    // Outside Tauri, IPC unavailable errors degrade to empty store
    for (const msg of [
      "window is not defined",
      "__TAURI_INTERNALS__ missing",
      "tauri unavailable in node",
      "Cannot read properties of undefined (reading 'invoke')",
    ]) {
      mockIsTauriValue = false
      forceReadError = new Error(msg)
      expect(await listBatchUnits(PROJECT)).toEqual([])
    }

    // Inside Tauri, same IPC error fails closed
    mockIsTauriValue = true
    forceReadError = new Error("tauri unavailable inside runtime")
    await expect(listBatchUnits(PROJECT)).rejects.toThrow(/Failed to read/)
    forceReadError = null
    mockIsTauriValue = false

    // Corrupt root / schemaVersion / units / unit record / chapter / mechanicalGate / snapshotStaged / scorecard audit
    const corruptPayloads: Array<{ payload: string; match: RegExp }> = [
      { payload: "[]", match: /root must be a JSON object/ },
      { payload: JSON.stringify({ schemaVersion: 2, units: {} }), match: /unsupported schemaVersion/ },
      { payload: JSON.stringify({ schemaVersion: 1, units: [] }), match: /units field must be an object/ },
      { payload: JSON.stringify({ schemaVersion: 1, units: { u1: "bad" } }), match: /unit "u1" must be an object/ },
      {
        payload: JSON.stringify({
          schemaVersion: 1,
          units: { u1: { unitId: "u1-ok", status: "bogus", writerId: "w1", chapters: [] } },
        }),
        match: /invalid status/,
      },
      {
        payload: JSON.stringify({
          schemaVersion: 1,
          units: { u1: { unitId: "u1-ok", status: "planned", writerId: "w1", chapters: [] } },
        }),
        match: /invalid chapters array/,
      },
      {
        payload: JSON.stringify({
          schemaVersion: 1,
          units: { u1: { unitId: "u1-ok", status: "planned", writerId: "w1", chapters: ["bad"] } },
        }),
        match: /invalid chapter entry/,
      },
      {
        payload: JSON.stringify({
          schemaVersion: 1,
          units: { u1: { unitId: "u1-ok", status: "planned", writerId: "w1", chapters: [{ chapterNumber: 0, stage: "planned" }] } },
        }),
        match: /invalid chapterNumber/,
      },
      {
        payload: JSON.stringify({
          schemaVersion: 1,
          units: { u1: { unitId: "u1-ok", status: "planned", writerId: "w1", chapters: [{ chapterNumber: 1, stage: "bad_stage" }] } },
        }),
        match: /invalid stage/,
      },
      {
        payload: JSON.stringify({
          schemaVersion: 1,
          units: {
            u1: {
              unitId: "u1-ok",
              status: "drafting",
              writerId: "w1",
              chapters: [{ chapterNumber: 1, stage: "writing", mechanicalGate: { passed: "yes" } }],
            },
          },
        }),
        match: /invalid mechanicalGate/,
      },
      {
        payload: JSON.stringify({
          schemaVersion: 1,
          units: {
            u1: {
              unitId: "u1-ok",
              status: "drafting",
              writerId: "w1",
              chapters: [{ chapterNumber: 1, stage: "writing", snapshotStaged: { staged: "yes" } }],
            },
          },
        }),
        match: /invalid snapshotStaged/,
      },
      {
        payload: JSON.stringify({
          schemaVersion: 1,
          units: {
            u1: {
              unitId: "u1-ok",
              status: "blind_review",
              writerId: "w1",
              chapters: [{ chapterNumber: 1, stage: "mech_checked" }],
              latestScorecard: { recordedAt: 123 },
            },
          },
        }),
        match: /invalid scorecard audit record/,
      },
      {
        payload: JSON.stringify({
          schemaVersion: 1,
          units: {
            u1: {
              unitId: "u1-ok",
              status: "blind_review",
              writerId: "w1",
              chapters: [{ chapterNumber: 1, stage: "mech_checked" }],
              latestScorecard: {
                recordedAt: "2026-01-01T00:00:00.000Z",
                passed: true,
                p0Count: 0,
                p1Count: 0,
                failureCodes: [],
                failureReasons: [],
                chapterBindings: [{ chapterNumber: "1", draftId: "d1", bodySha256: SHA_1 }],
              },
            },
          },
        }),
        match: /invalid scorecard chapterBindings/,
      },
    ]

    for (const item of corruptPayloads) {
      mockFiles.set(storePath, item.payload)
      await expect(listBatchUnits(PROJECT)).rejects.toThrow(item.match)
    }

    // Valid BOM-prefixed store with fallback defaults for optional/non-string fields
    const validRaw = `\uFEFF${JSON.stringify({
      schemaVersion: 1,
      updatedAt: 123,
      units: {
        "u-parsed": {
          unitId: "u-parsed",
          title: "已加载单元",
          status: "committed",
          writerId: "writer-01",
          writerSessionId: "sess-1",
          writerModel: "claude-sonnet-4",
          policy: "invalid-non-object-policy",
          readyToCommit: false,
          chapters: [
            {
              chapterNumber: 1,
              stage: "accepted",
              draftId: "d-1",
              bodySha256: SHA_1,
              revisionRound: -5,
              mechanicalGate: { passed: true, p0Count: 0, p1Count: 0, blockingGate: "none", checkedAt: 99, bodySha256: SHA_1 },
              snapshotStaged: { staged: true, snapshotSha256: SNAP_SHA_LOWER, stagedAt: 88 },
              acceptedAt: "2026-01-01T00:00:00.000Z",
              archivedDraftIds: ["old-1", 42],
              updatedAt: 77,
            },
          ],
          latestScorecard: {
            recordedAt: "2026-01-01T00:00:00.000Z",
            passed: true,
            p0Count: 0,
            p1Count: 0,
            computedUnitAverage: 9.2,
            minDimensionObserved: 9.0,
            failureCodes: [],
            failureReasons: [],
            chapterBindings: [{ chapterNumber: 1, draftId: "d-1", bodySha256: SHA_1 }],
          },
          reviewHistory: "not-array",
          lastGateFailureReasons: ["warn", 123],
          failureReason: "none",
          createdAt: 1,
          updatedAt: 2,
          gatedAt: "2026-01-01T00:00:00.000Z",
          committedAt: "2026-01-01T00:01:00.000Z",
          archivedAt: "2026-01-01T00:02:00.000Z",
        },
        "u-policy-partial": {
          unitId: "u-policy-partial",
          status: "planned",
          writerId: "writer-02",
          policy: {
            minAverageScore: "bad",
            minDimensionScore: 8.5,
            maxP1Issues: "bad",
            requireSoulQuestions: "bad",
            minSoulQuestionsPassed: "bad",
            requireSnapshotStaged: true,
            requiresHumanAccept: false,
          },
          chapters: [{ chapterNumber: 2, stage: "planned", archivedDraftIds: "bad" }],
          lastGateFailureReasons: "bad",
        },
      },
    })}`
    mockFiles.set(storePath, validRaw)
    const parsed = await getBatchUnitState(PROJECT, "u-parsed")
    expect(parsed).not.toBeNull()
    expect(parsed?.chapters[0]?.revisionRound).toBe(0)
    expect(parsed?.chapters[0]?.archivedDraftIds).toEqual(["old-1"])
    expect(parsed?.chapters[0]?.mechanicalGate?.blockingGate).toBe("none")
    expect(parsed?.chapters[0]?.mechanicalGate?.checkedAt).toBe("")
    expect(parsed?.chapters[0]?.snapshotStaged?.stagedAt).toBe("")
    expect(parsed?.lastGateFailureReasons).toEqual(["warn"])
    expect(parsed?.reviewHistory).toEqual([])
    expect(parsed?.gatedAt).toBe("2026-01-01T00:00:00.000Z")
    expect(parsed?.committedAt).toBe("2026-01-01T00:01:00.000Z")
    expect(parsed?.archivedAt).toBe("2026-01-01T00:02:00.000Z")

    const partial = await getBatchUnitState(PROJECT, "u-policy-partial")
    expect(partial?.policy.minDimensionScore).toBe(8.5)
    expect(partial?.policy.requireSnapshotStaged).toBe(true)
    expect(partial?.policy.requiresHumanAccept).toBe(false)
    expect(partial?.chapters[0]?.archivedDraftIds).toEqual([])
    expect(partial?.lastGateFailureReasons).toEqual([])
  })

  it("exhaustively validates blind-review scorecard structural, threshold, soul-question, verdict, and isolation errors", () => {
    const chapters = [
      { chapterNumber: 1, draftId: "d1", bodySha256: SHA_1 },
      { chapterNumber: 2, draftId: "d2", bodySha256: SHA_2 },
    ]
    const ctx = {
      expectedWriterId: "writer-01",
      writerSessionId: "sess-writer-01",
      writerModel: "claude-sonnet-4",
      chapters,
      policy: BASE_POLICY,
    }

    // Non-object JSON string & non-object JS value
    expect(validateBlindReviewScorecard("[]", ctx).failureCodes).toContain("SCORECARD_NOT_OBJECT")
    expect(validateBlindReviewScorecard(null, ctx).failureCodes).toContain("SCORECARD_NOT_OBJECT")
    expect(validateBlindReviewScorecard(42, ctx).failureCodes).toContain("SCORECARD_NOT_OBJECT")

    // BOM-prefixed valid JSON string passes & sorts out-of-order chapters
    const reversedCard = makeCard([chapters[1]!, chapters[0]!], {
      p1Issues: [{ chapterNumber: 1, code: "MINOR_PACE", message: "略快", quote: "  原文节选  " }],
    })
    const bomRes = validateBlindReviewScorecard(`\uFEFF${JSON.stringify(reversedCard)}`, ctx)
    expect(bomRes.valid).toBe(true)
    expect(bomRes.passed).toBe(true)
    expect(bomRes.normalizedScorecard?.chapters.map((c) => c.chapterNumber)).toEqual([1, 2])
    expect(bomRes.normalizedScorecard?.p1Issues[0]?.quote).toBe("原文节选")
    expect(bomRes.normalizedScorecard?.writerModel).toBe("claude-sonnet-4")
    expect(bomRes.normalizedScorecard?.reviewerModel).toBe("gpt-4.1")

    // Non-array chapters, non-array p0/p1 issues, invalid issue items, missing/bad soulQuestions, invalid verdict
    const broken = validateBlindReviewScorecard(
      {
        reviewerId: "",
        writerId: "other-writer",
        reviewerRole: "writer",
        blindIsolated: false,
        chapters: "not-array",
        p0Issues: "not-array",
        p1Issues: ["not-obj", { chapterNumber: 0, code: "", message: "" }],
        soulQuestions: "not-obj",
        verdict: "maybe",
      },
      ctx,
    )
    expect(broken.valid).toBe(false)
    expect(broken.passed).toBe(false)
    expect(broken.normalizedScorecard).toBeUndefined()
    expect(broken.failureCodes).toEqual(
      expect.arrayContaining([
        "MISSING_REVIEWER_ID",
        "INVALID_REVIEWER_ROLE",
        "BLIND_ISOLATION_VIOLATED",
        "WRITER_ID_MISMATCH",
        "CHAPTER_COVERAGE_MISMATCH",
        "INVALID_ISSUES_FIELD",
        "SOUL_QUESTIONS_FAILED",
        "INVALID_VERDICT",
      ]),
    )

    // Chapter-level failures: non-object item, unknown chapter, draftId/sha mismatch, bad dimensions, duplicate chapter, missing chapter
    const chapterIssues = validateBlindReviewScorecard(
      makeCard(chapters, {
        chapters: [
          "not-an-object",
          { chapterNumber: 99, draftId: "d99", bodySha256: SHA_1, dimensions: { a: 9, b: 9, c: 9 } },
          { chapterNumber: 1, draftId: "wrong-id", bodySha256: "not-sha", dimensions: "bad" },
          { chapterNumber: 1, draftId: "d1", bodySha256: SHA_1, dimensions: { a: 9, b: 9 } },
          { chapterNumber: 1, draftId: "d1", bodySha256: SHA_1, dimensions: { a: 11, b: 9, c: 9 } },
          { chapterNumber: 1, draftId: "d1", bodySha256: SHA_1, dimensions: { a: 8.0, b: 8.0, c: 8.0 }, averageScore: 9.8 },
          { chapterNumber: 1, draftId: "d1", bodySha256: SHA_1, dimensions: { a: 9.5, b: 9.5, c: 9.5 }, averageScore: 9.5 },
        ],
        p1Issues: [
          { chapterNumber: 1, code: "P1_1", message: "m1" },
          { chapterNumber: 1, code: "P1_2", message: "m2" },
          { chapterNumber: 1, code: "P1_3", message: "m3", quote: "   " },
        ],
        soulQuestions: { passed: 4, total: 3 },
        verdict: "revise",
        summary: "   ",
      }),
      ctx,
    )
    expect(chapterIssues.passed).toBe(false)
    expect(chapterIssues.failureCodes).toEqual(
      expect.arrayContaining([
        "INVALID_CHAPTER_SCORE",
        "CHAPTER_COVERAGE_MISMATCH",
        "DRAFT_ID_MISMATCH",
        "DRAFT_SHA256_MISMATCH",
        "INVALID_DIMENSIONS",
        "AVERAGE_SCORE_MISMATCH",
        "DIMENSION_BELOW_THRESHOLD",
        "CHAPTER_SCORE_BELOW_THRESHOLD",
        "UNIT_SCORE_BELOW_THRESHOLD",
        "P1_ISSUES_EXCEEDED",
        "SOUL_QUESTIONS_FAILED",
        "VERDICT_NOT_PASS",
      ]),
    )

    // Missing soulQuestions when required vs optional; optional soulQuestions with non-string notes filtered
    const missingSoulReq = validateBlindReviewScorecard(makeCard(chapters, { soulQuestions: undefined }), ctx)
    expect(missingSoulReq.failureCodes).toContain("SOUL_QUESTIONS_FAILED")

    const optionalSoulCtx = {
      ...ctx,
      policy: { ...BASE_POLICY, requireSoulQuestions: false, requireHeterogeneousModel: true },
    }
    const optionalSoulMissing = validateBlindReviewScorecard(
      makeCard(chapters, { soulQuestions: undefined, summary: undefined }),
      optionalSoulCtx,
    )
    expect(optionalSoulMissing.passed).toBe(true)
    expect(optionalSoulMissing.normalizedScorecard?.soulQuestions).toBeUndefined()
    expect(optionalSoulMissing.normalizedScorecard?.summary).toBeUndefined()

    const optionalSoulWithMixedNotes = validateBlindReviewScorecard(
      makeCard(chapters, { soulQuestions: { passed: 1, total: 2, notes: ["ok", 123] } }),
      optionalSoulCtx,
    )
    expect(optionalSoulWithMixedNotes.passed).toBe(true)
    expect(optionalSoulWithMixedNotes.normalizedScorecard?.soulQuestions).toEqual({
      passed: 1,
      total: 2,
      notes: ["ok"],
    })

    // Heterogeneous model gate blocks same-family writer/reviewer models
    const sameModelRes = validateBlindReviewScorecard(
      makeCard(chapters, { reviewerModel: "claude-opus-4" }),
      optionalSoulCtx,
    )
    expect(sameModelRes.passed).toBe(false)
    expect(sameModelRes.failureCodes.length).toBeGreaterThan(0)
  })

  it("covers attachUnitDraft validation, idempotent re-attach, mechanical gate, snapshot staging, and gated demotion", async () => {
    await expect(
      attachUnitDraft(PROJECT, { unitId: "missing-unit", chapterNumber: 1 }),
    ).rejects.toThrow(/BATCH_UNIT_NOT_FOUND/)

    const unit = await createBatchUnit(PROJECT, {
      unitId: "unit-attach",
      startChapter: 1,
      unitSize: 2,
      writerId: "writer-01",
      nowMs: 1_000,
    })

    // Chapter not in unit
    await expect(
      attachUnitDraft(PROJECT, { unitId: unit.unitId, chapterNumber: 9 }),
    ).rejects.toThrow(/CHAPTER_NOT_IN_UNIT/)

    // Providing only one of draftId / bodySha256 throws
    await expect(
      attachUnitDraft(PROJECT, { unitId: unit.unitId, chapterNumber: 1, draftId: "d1" }),
    ).rejects.toThrow(/draftId 与 bodySha256 必须同时提供/)
    await expect(
      attachUnitDraft(PROJECT, { unitId: unit.unitId, chapterNumber: 1, bodySha256: SHA_1 }),
    ).rejects.toThrow(/draftId 与 bodySha256 必须同时提供/)

    // Invalid draftId & bodySha256
    await expect(
      attachUnitDraft(PROJECT, { unitId: unit.unitId, chapterNumber: 1, draftId: "bad/draft", bodySha256: SHA_1 }),
    ).rejects.toThrow(/Invalid draftId/)
    await expect(
      attachUnitDraft(PROJECT, { unitId: unit.unitId, chapterNumber: 1, draftId: "d1", bodySha256: "xyz" }),
    ).rejects.toThrow(/Invalid bodySha256/)

    // Mechanical gate before draft binding throws
    await expect(
      attachUnitDraft(PROJECT, {
        unitId: unit.unitId,
        chapterNumber: 1,
        mechanicalGate: { passed: true, p0Count: 0, p1Count: 0 },
      }),
    ).rejects.toThrow(/记录 mechanicalGate 前必须先绑定/)

    // Bind draft with uppercase SHA -> normalized to lowercase; failing mechanical gate does not advance to mech_checked
    const afterBind = await attachUnitDraft(PROJECT, {
      unitId: unit.unitId,
      chapterNumber: 1,
      draftId: "d1-r1",
      bodySha256: SHA_1_UPPER,
      mechanicalGate: { passed: false, p0Count: 0, p1Count: 1, blockingGate: "anti-ai" },
      nowMs: 2_000,
    })
    expect(afterBind.status).toBe("drafting")
    expect(afterBind.chapters[0]?.bodySha256).toBe(SHA_1_LOWER)
    expect(afterBind.chapters[0]?.stage).toBe("writing")
    expect(afterBind.chapters[0]?.revisionRound).toBe(1)

    // Re-attaching identical draftId + sha does NOT bump revisionRound; updating mechanicalGate advances to mech_checked
    const idempotent = await attachUnitDraft(PROJECT, {
      unitId: unit.unitId,
      chapterNumber: 1,
      draftId: "d1-r1",
      bodySha256: SHA_1_LOWER,
      mechanicalGate: { passed: true, p0Count: 0, p1Count: 0 },
      nowMs: 2_500,
    })
    expect(idempotent.chapters[0]?.revisionRound).toBe(1)
    expect(idempotent.chapters[0]?.stage).toBe("mech_checked")

    // Metadata-only snapshotStaged (staged: false -> keeps stage; staged: true with uppercase sha -> snapshot_staged)
    const unstaged = await attachUnitDraft(PROJECT, {
      unitId: unit.unitId,
      chapterNumber: 1,
      snapshotStaged: { staged: false },
      nowMs: 2_600,
    })
    expect(unstaged.chapters[0]?.stage).toBe("mech_checked")

    const staged = await attachUnitDraft(PROJECT, {
      unitId: unit.unitId,
      chapterNumber: 1,
      snapshotStaged: { staged: true, snapshotSha256: SNAP_SHA_UPPER },
      nowMs: 2_700,
    })
    expect(staged.chapters[0]?.stage).toBe("snapshot_staged")
    expect(staged.chapters[0]?.snapshotStaged?.snapshotSha256).toBe(SNAP_SHA_LOWER)

    // Changing bodySha256 clears stale mechanicalGate and transitions snapshot_staged -> patched
    const shaChanged = await attachUnitDraft(PROJECT, {
      unitId: unit.unitId,
      chapterNumber: 1,
      draftId: "d1-r1",
      bodySha256: SHA_1,
      nowMs: 2_800,
    })
    expect(shaChanged.chapters[0]?.revisionRound).toBe(2)
    expect(shaChanged.chapters[0]?.mechanicalGate).toBeUndefined()
    expect(shaChanged.chapters[0]?.stage).toBe("patched")

    // Re-pass ch1 + bind ch2 -> submit -> pass scorecard -> evaluate gate (gated)
    await attachUnitDraft(PROJECT, {
      unitId: unit.unitId,
      chapterNumber: 1,
      mechanicalGate: { passed: true, p0Count: 0, p1Count: 0 },
      nowMs: 2_900,
    })
    await attachUnitDraft(PROJECT, {
      unitId: unit.unitId,
      chapterNumber: 2,
      draftId: "d2-r1",
      bodySha256: SHA_2,
      mechanicalGate: { passed: true, p0Count: 0, p1Count: 0 },
      nowMs: 2_950,
    })
    await submitUnitForBlindReview(PROJECT, { unitId: unit.unitId, nowMs: 3_000 })
    const rec = await recordUnitBlindReviewScorecard(PROJECT, {
      unitId: unit.unitId,
      scorecard: makeCard([
        { chapterNumber: 1, draftId: "d1-r1", bodySha256: SHA_1 },
        { chapterNumber: 2, draftId: "d2-r1", bodySha256: SHA_2 },
      ]),
      nowMs: 3_100,
    })
    expect(rec.passed).toBe(true)
    const gated = await evaluateUnitGate(PROJECT, { unitId: unit.unitId, nowMs: 3_200 })
    expect(gated.passed).toBe(true)
    expect(gated.unit.status).toBe("gated")

    // Modifying a draft on a gated unit demotes status back to drafting and clears gatedAt
    const demoted = await attachUnitDraft(PROJECT, {
      unitId: unit.unitId,
      chapterNumber: 2,
      draftId: "d2-r2",
      bodySha256: SHA_1_LOWER,
      nowMs: 3_300,
    })
    expect(demoted.status).toBe("drafting")
    expect(demoted.readyToCommit).toBe(false)
    expect(demoted.gatedAt).toBeUndefined()

    // Terminal unit rejects attachUnitDraft and evaluateUnitGate
    await finalizeBatchUnit(PROJECT, { unitId: unit.unitId, outcome: "archive", nowMs: 3_400 })
    await expect(
      attachUnitDraft(PROJECT, { unitId: unit.unitId, chapterNumber: 1 }),
    ).rejects.toThrow(/BATCH_UNIT_TERMINAL/)
    await expect(
      evaluateUnitGate(PROJECT, { unitId: unit.unitId }),
    ).rejects.toThrow(/BATCH_UNIT_TERMINAL/)
  })

  it("covers submitUnitForBlindReview & recordUnitBlindReviewScorecard transitions, stale gate, and reviewHistory cap", async () => {
    const planned = await createBatchUnit(PROJECT, {
      unitId: "unit-trans",
      startChapter: 10,
      unitSize: 1,
      writerId: "writer-01",
      nowMs: 1_000,
    })

    // Planned cannot submit or record scorecard
    await expect(submitUnitForBlindReview(PROJECT, { unitId: planned.unitId })).rejects.toThrow(/INVALID_TRANSITION/)
    await expect(
      recordUnitBlindReviewScorecard(PROJECT, { unitId: planned.unitId, scorecard: {} }),
    ).rejects.toThrow(/INVALID_TRANSITION/)

    // Bind draft without mechanicalGate -> blocked by missing mechanicalGate
    await attachUnitDraft(PROJECT, {
      unitId: planned.unitId,
      chapterNumber: 10,
      draftId: "d10-r1",
      bodySha256: SHA_1,
      nowMs: 1_100,
    })
    const noMech = await submitUnitForBlindReview(PROJECT, { unitId: planned.unitId, nowMs: 1_200 })
    expect(noMech.submitted).toBe(false)
    expect(noMech.blockingReasons[0]).toContain("尚未通过机械门控检查")

    // Inject stale mechanicalGate bodySha256 in store -> blocked by expired mechanicalGate digest
    const storePath = batchUnitsFilePath(PROJECT)
    const rawStore = JSON.parse(mockFiles.get(storePath)!) as {
      units: Record<string, BatchUnitRecord>
    }
    rawStore.units[planned.unitId]!.chapters[0]!.mechanicalGate = {
      passed: true,
      p0Count: 0,
      p1Count: 0,
      checkedAt: new Date(1_250).toISOString(),
      bodySha256: SHA_2,
    }
    mockFiles.set(storePath, JSON.stringify(rawStore))
    const staleMech = await submitUnitForBlindReview(PROJECT, { unitId: planned.unitId, nowMs: 1_300 })
    expect(staleMech.submitted).toBe(false)
    expect(staleMech.blockingReasons[0]).toContain("机械门控摘要已过期")

    // Pass mechanical gate + stage snapshot -> submit succeeds; resubmitting while in blind_review also succeeds
    await attachUnitDraft(PROJECT, {
      unitId: planned.unitId,
      chapterNumber: 10,
      mechanicalGate: { passed: true, p0Count: 0, p1Count: 0 },
      snapshotStaged: { staged: true },
      nowMs: 1_400,
    })
    const sub1 = await submitUnitForBlindReview(PROJECT, { unitId: planned.unitId, nowMs: 1_500 })
    expect(sub1.submitted).toBe(true)
    const sub2 = await submitUnitForBlindReview(PROJECT, { unitId: planned.unitId, nowMs: 1_600 })
    expect(sub2.submitted).toBe(true)

    // Record 21 failing scorecards (cycle submit -> record fail) to exercise MAX_REVIEW_HISTORY (20) cap
    for (let i = 0; i < 21; i += 1) {
      if (i > 0) {
        await submitUnitForBlindReview(PROJECT, { unitId: planned.unitId, nowMs: 2_000 + i * 10 })
      }
      const res = await recordUnitBlindReviewScorecard(PROJECT, {
        unitId: planned.unitId,
        scorecardJson: "{broken",
        nowMs: 2_005 + i * 10,
      })
      expect(res.passed).toBe(false)
    }

    // Passing review preserves snapshot_staged stage on chapter
    await submitUnitForBlindReview(PROJECT, { unitId: planned.unitId, nowMs: 3_000 })
    const passRes = await recordUnitBlindReviewScorecard(PROJECT, {
      unitId: planned.unitId,
      scorecard: makeCard([{ chapterNumber: 10, draftId: "d10-r1", bodySha256: SHA_1 }]),
      nowMs: 3_100,
    })
    expect(passRes.passed).toBe(true)
    expect(passRes.unit.reviewHistory).toHaveLength(20)
    expect(passRes.unit.chapters[0]?.stage).toBe("snapshot_staged")
  })

  it("covers evaluateUnitGate blocking reasons, snapshot requirement, gated demotion, and finalizeBatchUnit edge paths", async () => {
    const unit = await createAndSubmitTwoChapterUnit("unit-gate-cov", {
      requireSnapshotStaged: true,
      requiresHumanAccept: false,
    })

    // Evaluate gate before scorecard -> missing scorecard + missing snapshotStaged
    const beforeCard = await evaluateUnitGate(PROJECT, { unitId: unit.unitId, nowMs: 3_500 })
    expect(beforeCard.passed).toBe(false)
    expect(beforeCard.blockingReasons).toEqual(
      expect.arrayContaining([
        "缺少冷盲审 JSON 评分卡记录",
        "第 1 章尚未完成快照暂存（snapshot_staged）",
        "第 2 章尚未完成快照暂存（snapshot_staged）",
      ]),
    )

    // Failing scorecard with empty failureCodes fallback ("UNKNOWN")
    await recordUnitBlindReviewScorecard(PROJECT, {
      unitId: unit.unitId,
      scorecard: makeCard(
        [
          { chapterNumber: 1, draftId: "draft-1-r1", bodySha256: SHA_1 },
          { chapterNumber: 2, draftId: "draft-2-r1", bodySha256: SHA_2 },
        ],
        { verdict: "reject" },
      ),
      nowMs: 3_600,
    })
    const storePath = batchUnitsFilePath(PROJECT)
    const rawStore = JSON.parse(mockFiles.get(storePath)!) as {
      units: Record<string, BatchUnitRecord>
    }
    rawStore.units[unit.unitId]!.latestScorecard!.failureCodes = []
    mockFiles.set(storePath, JSON.stringify(rawStore))
    const failedUnknown = await evaluateUnitGate(PROJECT, { unitId: unit.unitId, nowMs: 3_700 })
    expect(failedUnknown.passed).toBe(false)
    expect(failedUnknown.blockingReasons.some((r) => r.includes("UNKNOWN"))).toBe(true)

    // Pass blind review + stage both chapters -> gated
    await submitUnitForBlindReview(PROJECT, { unitId: unit.unitId, nowMs: 4_000 })
    await recordUnitBlindReviewScorecard(PROJECT, {
      unitId: unit.unitId,
      scorecard: makeCard([
        { chapterNumber: 1, draftId: "draft-1-r1", bodySha256: SHA_1 },
        { chapterNumber: 2, draftId: "draft-2-r1", bodySha256: SHA_2 },
      ]),
      nowMs: 4_100,
    })
    await attachUnitDraft(PROJECT, { unitId: unit.unitId, chapterNumber: 1, snapshotStaged: { staged: true }, nowMs: 4_150 })
    await attachUnitDraft(PROJECT, { unitId: unit.unitId, chapterNumber: 2, snapshotStaged: { staged: true }, nowMs: 4_160 })
    const gated = await evaluateUnitGate(PROJECT, { unitId: unit.unitId, nowMs: 4_200 })
    expect(gated.passed).toBe(true)
    expect(gated.unit.status).toBe("gated")

    // Unstage ch1 while still in gated status -> commit sees GATE_NOT_PASSED; evaluateUnitGate demotes back to drafting
    await attachUnitDraft(PROJECT, { unitId: unit.unitId, chapterNumber: 1, snapshotStaged: { staged: false }, nowMs: 4_250 })
    const blockedCommit = await finalizeBatchUnit(PROJECT, {
      unitId: unit.unitId,
      outcome: "commit",
      executor: async () => undefined,
      nowMs: 4_260,
    })
    expect(blockedCommit.finalized).toBe(false)
    expect(blockedCommit.code).toBe("GATE_NOT_PASSED")

    const demotedByGate = await evaluateUnitGate(PROJECT, { unitId: unit.unitId, nowMs: 4_270 })
    expect(demotedByGate.passed).toBe(false)
    expect(demotedByGate.unit.status).toBe("drafting")
    expect(demotedByGate.unit.gatedAt).toBeUndefined()

    // Re-stage & re-gate -> commit without executor hits COMMIT_EXECUTOR_REQUIRED (requiresHumanAccept is false)
    await attachUnitDraft(PROJECT, { unitId: unit.unitId, chapterNumber: 1, snapshotStaged: { staged: true }, nowMs: 4_300 })
    await evaluateUnitGate(PROJECT, { unitId: unit.unitId, nowMs: 4_310 })
    const noExec = await finalizeBatchUnit(PROJECT, {
      unitId: unit.unitId,
      outcome: "commit",
      nowMs: 4_320,
    })
    expect(noExec.finalized).toBe(false)
    expect(noExec.code).toBe("COMMIT_EXECUTOR_REQUIRED")

    // Executor returns void (no executionReceipt) -> COMMITTED
    const committedVoid = await finalizeBatchUnit(PROJECT, {
      unitId: unit.unitId,
      outcome: "commit",
      executor: async () => undefined,
      nowMs: 4_400,
    })
    expect(committedVoid.finalized).toBe(true)
    expect(committedVoid.code).toBe("COMMITTED")
    expect(committedVoid.executionReceipt).toBeUndefined()

    // Committed cannot transition to fail
    await expect(
      finalizeBatchUnit(PROJECT, { unitId: unit.unitId, outcome: "fail", reason: "late" }),
    ).rejects.toThrow(/BATCH_UNIT_IMMUTABLE/)
  })

  it("covers commit failure without rollback -> failed, archive->fail immutability, and listBatchUnits tie-breaking sort", async () => {
    const u1 = await createAndSubmitTwoChapterUnit("unit-fail-commit", { requiresHumanAccept: false })
    await recordUnitBlindReviewScorecard(PROJECT, {
      unitId: u1.unitId,
      scorecard: makeCard([
        { chapterNumber: 1, draftId: "draft-1-r1", bodySha256: SHA_1 },
        { chapterNumber: 2, draftId: "draft-2-r1", bodySha256: SHA_2 },
      ]),
      nowMs: 3_200,
    })
    await evaluateUnitGate(PROJECT, { unitId: u1.unitId, nowMs: 3_300 })

    // Executor error with rollbackToGatedOnError omitted -> transitions to failed
    const failCommit = await finalizeBatchUnit(PROJECT, {
      unitId: u1.unitId,
      outcome: "commit",
      executor: async () => {
        throw new Error("fatal commit error")
      },
      nowMs: 3_400,
    })
    expect(failCommit.finalized).toBe(false)
    expect(failCommit.code).toBe("COMMIT_EXECUTION_FAILED")
    expect(failCommit.rolledBackToGated).toBe(false)
    expect(failCommit.unit.status).toBe("failed")

    // Archived unit cannot be marked failed; archive without reason leaves failureReason undefined
    const uArch = await createBatchUnit(PROJECT, {
      unitId: "unit-arch-only",
      startChapter: 30,
      unitSize: 1,
      writerId: "writer-01",
      nowMs: 5_000,
    })
    const archRes = await finalizeBatchUnit(PROJECT, {
      unitId: uArch.unitId,
      outcome: "archive",
      reason: "   ",
      nowMs: 5_100,
    })
    expect(archRes.code).toBe("ARCHIVED")
    expect(archRes.unit.failureReason).toBeUndefined()
    await expect(
      finalizeBatchUnit(PROJECT, { unitId: uArch.unitId, outcome: "fail", reason: "nope" }),
    ).rejects.toThrow(/BATCH_UNIT_IMMUTABLE/)

    // Tie-breaking sort in listBatchUnits: same chapterNumbers[0], then createdAt, then unitId
    const uB = await createBatchUnit(PROJECT, { unitId: "unit-b", startChapter: 1, unitSize: 1, writerId: "w", nowMs: 1_000 })
    await finalizeBatchUnit(PROJECT, { unitId: uB.unitId, outcome: "archive", nowMs: 1_001 })
    const uA = await createBatchUnit(PROJECT, { unitId: "unit-a", startChapter: 1, unitSize: 1, writerId: "w", nowMs: 1_000 })
    await finalizeBatchUnit(PROJECT, { unitId: uA.unitId, outcome: "archive", nowMs: 1_002 })
    const uLater = await createBatchUnit(PROJECT, { unitId: "unit-c", startChapter: 1, unitSize: 1, writerId: "w", nowMs: 2_000 })
    expect(uLater.status).toBe("planned")

    const listed = await listBatchUnits(PROJECT)
    const ch1Ids = listed.filter((u) => u.chapterNumbers[0] === 1).map((u) => u.unitId)
    expect(ch1Ids).toEqual(["unit-a", "unit-b", "unit-fail-commit", "unit-c"])
  })
})
