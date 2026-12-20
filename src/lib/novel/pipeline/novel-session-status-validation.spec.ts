import { describe, expect, it } from "vitest"
import { createEmptyDecisionGate, type DeepChapterDecisionGates } from "../chapter/deep-chapter-decision-gates"
import type { DraftGateStatus } from "../lifecycle-types"
import type { NovelDraftArtifact, PendingDraftFile } from "./novel-session-status-types"
import {
  assertManagedDeepChapterDraft,
  buildDraftAdoptionGateReviewUpdate,
  createManagedAdoptionGate,
  digestManagedDraftBody,
  getManagedDraftAdoptionGate,
  preverifyBatchFiles,
  validateAndBackfillNovelSessionStatus,
  validateLoadedStatusStructure,
} from "./novel-session-status-validation"
import {
  BOOK_OPTIMIZATION_CONCURRENCY_MAX,
  BOOK_OPTIMIZATION_EXTRA_INSTRUCTION_MAX_LENGTH,
  BOOK_OPTIMIZATION_MAX_CHAPTERS_HARD_CAP,
  BOOK_OPTIMIZATION_MAX_RETRIES_HARD_CAP,
  createBookOptimizationPresetPolicy,
} from "../book-optimization/types"
import {
  DE_AI_BATCH_MAX_CHAPTER_NUMBER,
  DE_AI_BATCH_MAX_CONCURRENCY,
  DE_AI_BATCH_MAX_QUEUE_LENGTH,
  DE_AI_BATCH_MIN_CONCURRENCY,
  DE_AI_BATCH_SCHEMA,
} from "../de-ai-batch/types"

function makePassingGates(): DeepChapterDecisionGates {
  return {
    consistency: { ...createEmptyDecisionGate(), status: "passed", verdict: "pass" },
    anti_ai: { ...createEmptyDecisionGate(), status: "passed", verdict: "pass" },
    quality: { ...createEmptyDecisionGate(), status: "passed", verdict: "pass" },
    overall: "pass",
  }
}

function makeFailedGates(): DeepChapterDecisionGates {
  return {
    consistency: {
      ...createEmptyDecisionGate(),
      status: "failed",
      verdict: "fail",
      findings: [
        {
          type: "consistency",
          severity: "error",
          message: "角色冲突",
          evidence: "第3章设定冲突",
          relatedMemory: "人物小传",
          suggestion: "保持人物设定一致",
        },
      ],
    },
    anti_ai: { ...createEmptyDecisionGate(), status: "passed", verdict: "pass" },
    quality: { ...createEmptyDecisionGate(), status: "passed", verdict: "pass" },
    overall: "fail",
  }
}

function makeDraft(overrides: Partial<NovelDraftArtifact> = {}): NovelDraftArtifact {
  return {
    draft_id: "conv-1",
    session_id: "sess-1",
    conversation_id: "conv-1",
    source_task_id: "tsk-conv-1",
    user_request: "写第3章",
    chapter_number: 3,
    draft_status: "ready",
    content: "第三章正文内容",
    review_results: [],
    checkpoint: {
      version: 1,
      originalRequest: "写第3章",
      stage: "after_review",
      chapterNumber: 3,
    },
    decision_gates: makePassingGates(),
    created_at: "2026-06-01T00:00:00.000Z",
    updated_at: "2026-06-01T00:00:00.000Z",
    ...overrides,
  }
}

describe("novel-session-status-validation", () => {
  describe("createManagedAdoptionGate & getManagedDraftAdoptionGate", () => {
    it("covers gate missing, non-passed, invalid chapter/content, and passed sha digest", async () => {
      expect(await createManagedAdoptionGate(3, "正文", undefined, true)).toEqual({ status: "unassessed" })
      expect(await createManagedAdoptionGate(3, "正文", makeFailedGates(), true)).toEqual({ status: "blocked" })
      expect(await createManagedAdoptionGate(undefined, "正文", makePassingGates(), true)).toEqual({ status: "unassessed" })
      expect(await createManagedAdoptionGate(0, "正文", makePassingGates(), true)).toEqual({ status: "unassessed" })
      expect(await createManagedAdoptionGate(1.5, "正文", makePassingGates(), true)).toEqual({ status: "unassessed" })
      expect(await createManagedAdoptionGate(3, "  \n ", makePassingGates(), true)).toEqual({ status: "unassessed" })

      const passed = await createManagedAdoptionGate(3, "第三章正文内容", makePassingGates(), true)
      expect(passed.status).toBe("passed")
      expect(passed.bodySha256).toBe(await digestManagedDraftBody(3, "第三章正文内容"))
    })

    it("resolves pending, missing, blocked/partial/manual_review, unknown fallback, passed, and tampered drafts", async () => {
      expect(await getManagedDraftAdoptionGate(makeDraft({ draft_status: "pending" }))).toBe("partial")
      expect(await getManagedDraftAdoptionGate(makeDraft({ adoption_gate: undefined }))).toBe("unassessed")
      expect(await getManagedDraftAdoptionGate(makeDraft({ adoption_gate: { status: "partial" } }))).toBe("partial")
      expect(await getManagedDraftAdoptionGate(makeDraft({ adoption_gate: { status: "manual_review" } }))).toBe("manual_review")
      expect(await getManagedDraftAdoptionGate(makeDraft({ adoption_gate: { status: "blocked" } }))).toBe("blocked")
      expect(
        await getManagedDraftAdoptionGate(
          makeDraft({ adoption_gate: { status: "unknown" as unknown as DraftGateStatus } }),
        ),
      ).toBe("unassessed")

      const validGate = await createManagedAdoptionGate(3, "第三章正文内容", makePassingGates(), true)
      expect(await getManagedDraftAdoptionGate(makeDraft({ adoption_gate: validGate }))).toBe("passed")
      expect(
        await getManagedDraftAdoptionGate(makeDraft({ content: "被篡改正文", adoption_gate: validGate })),
      ).toBe("unassessed")
    })
  })

  describe("assertManagedDeepChapterDraft", () => {
    it("enforces identity, session_id, and mode eligibility", () => {
      expect(() => assertManagedDeepChapterDraft(null, "conv-1", "accept")).toThrow(
        "No managed deep chapter draft found for this conversation.",
      )
      expect(() =>
        assertManagedDeepChapterDraft(makeDraft({ draft_id: "other" }), "conv-1", "accept"),
      ).toThrow()
      expect(() =>
        assertManagedDeepChapterDraft(makeDraft({ conversation_id: "other" }), "conv-1", "accept"),
      ).toThrow()
      expect(() =>
        assertManagedDeepChapterDraft(makeDraft({ session_id: undefined }), "conv-1", "accept"),
      ).toThrow()

      const readyDraft = makeDraft({ draft_status: "ready" })
      expect(assertManagedDeepChapterDraft(readyDraft, "conv-1", "accept")).toBe(readyDraft)
      expect(assertManagedDeepChapterDraft(readyDraft, "conv-1", "reject")).toBe(readyDraft)

      const pendingDraft = makeDraft({ draft_status: "pending" })
      expect(assertManagedDeepChapterDraft(pendingDraft, "conv-1", "reject")).toBe(pendingDraft)
      expect(() => assertManagedDeepChapterDraft(pendingDraft, "conv-1", "accept")).toThrow(
        "Deep chapter draft is not eligible for accept in status pending.",
      )
      expect(() =>
        assertManagedDeepChapterDraft(makeDraft({ draft_status: "accepted" }), "conv-1", "reject"),
      ).toThrow("Deep chapter draft is not eligible for reject in status accepted.")
    })
  })

  describe("preverifyBatchFiles", () => {
    it("passes valid batch files and throws descriptive error on verification failure", () => {
      const okFile: PendingDraftFile = {
        path: "/proj/.novel/status.json",
        content: "{\"ok\":true}",
        label: "状态文件",
        verify: (parsed) => typeof parsed === "object" && parsed !== null,
      }
      expect(() => preverifyBatchFiles([okFile])).not.toThrow()

      const badFile: PendingDraftFile = {
        path: "/proj/.novel/drafts/a.json",
        content: "{\"ok\":false}",
        label: "草稿文件",
        verify: () => false,
      }
      expect(() => preverifyBatchFiles([okFile, badFile])).toThrow(
        "草稿文件 写入前校验失败（/proj/.novel/drafts/a.json）",
      )
    })
  })

  describe("buildDraftAdoptionGateReviewUpdate", () => {
    it("rejects stale draft snapshots when any guarded field diverges", async () => {
      const gate = await createManagedAdoptionGate(3, "第三章正文内容", makePassingGates(), true)
      const current = makeDraft({ adoption_gate: gate })

      const staleCases: Array<{ reviewed?: NovelDraftArtifact; chapterNumber?: number }> = [
        { reviewed: makeDraft({ adoption_gate: gate, session_id: "sess-2" }) },
        { reviewed: makeDraft({ adoption_gate: gate, content: "changed" }) },
        { reviewed: makeDraft({ adoption_gate: gate, updated_at: "2026-06-02T00:00:00.000Z" }) },
        { reviewed: makeDraft({ adoption_gate: gate, chapter_number: 4 }) },
        {
          reviewed: makeDraft({
            adoption_gate: gate,
            checkpoint: { version: 1, originalRequest: "写第3章", stage: "after_review", chapterNumber: 4 },
          }),
        },
        { reviewed: makeDraft({ adoption_gate: { ...gate, status: "blocked" } }) },
        { reviewed: makeDraft({ adoption_gate: { ...gate, bodySha256: "mismatch" } }) },
        { chapterNumber: 9 },
      ]

      for (const c of staleCases) {
        await expect(
          buildDraftAdoptionGateReviewUpdate({
            current,
            reviewed: c.reviewed ?? current,
            chapterNumber: c.chapterNumber ?? 3,
            decisionGates: makePassingGates(),
            reviewResults: [],
            finalConsistencyReviewed: true,
          }),
        ).rejects.toThrow("Draft changed during review; run the checks again")
      }

      // current.chapter_number undefined while checkpoint.chapterNumber mismatches target chapterNumber
      const cpMismatchCurrent = makeDraft({
        chapter_number: undefined,
        adoption_gate: gate,
        checkpoint: { version: 1, originalRequest: "写第3章", stage: "after_review", chapterNumber: 5 },
      })
      await expect(
        buildDraftAdoptionGateReviewUpdate({
          current: cpMismatchCurrent,
          reviewed: cpMismatchCurrent,
          chapterNumber: 3,
          decisionGates: makePassingGates(),
          reviewResults: [],
          finalConsistencyReviewed: true,
        }),
      ).rejects.toThrow("Draft changed during review; run the checks again")
    })

    it("serializes updated draft JSON with recomputed adoption gate when snapshot is intact", async () => {
      const gate = await createManagedAdoptionGate(3, "第三章正文内容", makePassingGates(), true)
      const current = makeDraft({ adoption_gate: gate })
      const reviewResults = [
        {
          type: "quality",
          severity: "info" as const,
          message: "节奏良好",
          evidence: "第3章结尾张力足",
          relatedMemory: "",
          suggestion: "保持当前节奏",
        },
      ]
      const res = await buildDraftAdoptionGateReviewUpdate({
        current,
        reviewed: current,
        chapterNumber: 3,
        decisionGates: makePassingGates(),
        reviewResults,
        finalConsistencyReviewed: true,
      })
      expect(res.gateStatus).toBe("passed")
      const parsed = JSON.parse(res.raw) as NovelDraftArtifact
      expect(parsed.chapter_number).toBe(3)
      expect(parsed.review_results).toEqual(reviewResults)
      expect(parsed.adoption_gate?.status).toBe("passed")
      expect(parsed.adoption_gate?.bodySha256).toBe(gate.bodySha256)
    })
  })

  describe("REV-013: book_optimization Zod schema guard in novelSessionStatusLoadSchema", () => {
    function makeBaseStatus(bookOptimization?: unknown): Record<string, unknown> {
      return {
        schema_version: "1",
        session_id: "sess-bo",
        source: "deep_chapter_generation",
        created_at: "2026-12-10T00:00:00.000Z",
        updated_at: "2026-12-10T00:00:00.000Z",
        status: "completed",
        active_step_index: null,
        current_task: {
          task_id: "t1",
          conversation_id: "c1",
          user_request: "optimize",
          checkpoint_stage: "completed",
          status: "completed",
        },
        draft: {
          draft_id: "d1",
          file_path: "",
          draft_status: "accepted",
          updated_at: "2026-12-10T00:00:00.000Z",
        },
        decision_gates: makePassingGates(),
        evidence_refs: [],
        ...(bookOptimization !== undefined ? { book_optimization: bookOptimization } : {}),
      }
    }

    function makeValidBookOptimization(): Record<string, unknown> {
      return {
        schemaVersion: "book-optimization/1.0",
        batchId: "book-opt-1",
        phase: "running",
        policy: createBookOptimizationPresetPolicy("serial_threshold_repair"),
        startedAt: "2026-12-10T00:00:00.000Z",
        updatedAt: "2026-12-10T00:01:00.000Z",
        queue: [1, 2],
        perChapter: {
          "1": {
            status: "ready",
            attempts: 1,
            retriesUsed: 1,
            ingestStatus: "ok",
            updatedAt: "2026-12-10T00:01:00.000Z",
          },
        },
      }
    }

    it("accepts valid BookOptimizationState and rejects malformed shapes", () => {
      const valid = validateAndBackfillNovelSessionStatus(makeBaseStatus(makeValidBookOptimization()))
      expect(valid).not.toBeNull()
      expect(valid?.book_optimization?.batchId).toBe("book-opt-1")
      expect(valid?.book_optimization?.queue).toEqual([1, 2])
      expect(valid?.book_optimization?.perChapter[1]?.status).toBe("ready")

      const malformedCases: unknown[] = [
        null,
        "corrupt",
        { ...makeValidBookOptimization(), schemaVersion: "book-optimization/9.9" },
        { ...makeValidBookOptimization(), batchId: "" },
        { ...makeValidBookOptimization(), phase: "unknown_phase" },
        { ...makeValidBookOptimization(), queue: "not-an-array" },
        { ...makeValidBookOptimization(), queue: [0, -1] },
        { ...makeValidBookOptimization(), perChapter: null },
        { ...makeValidBookOptimization(), perChapter: { abc: { status: "ready", attempts: 1, retriesUsed: 0 } } },
        { ...makeValidBookOptimization(), perChapter: { "1": { status: "bogus", attempts: 1, retriesUsed: 0 } } },
        { ...makeValidBookOptimization(), policy: null },
      ]
      for (const bad of malformedCases) {
        expect(validateAndBackfillNovelSessionStatus(makeBaseStatus(bad))).toBeNull()
      }
    })

    it("REV-035: accepts honest idle bootstrap session status with superseded placeholder draft", () => {
      const idleBootstrap = {
        ...makeBaseStatus(makeValidBookOptimization()),
        status: "idle",
        current_task: {
          task_id: "book-optimization-bootstrap",
          conversation_id: "book-optimization-bootstrap",
          user_request: "book-optimization",
          checkpoint_stage: "started",
          status: "idle",
        },
        draft: {
          draft_id: "book-optimization-bootstrap",
          file_path: "",
          draft_status: "superseded",
          updated_at: "2026-12-10T00:00:00.000Z",
        },
      }
      const validated = validateLoadedStatusStructure(idleBootstrap as never)
      expect(validated).not.toBeNull()
      expect(validated?.status).toBe("idle")
      expect(validated?.current_task.status).toBe("idle")
      expect(validated?.draft.draft_status).toBe("superseded")
      expect(validated?.draft.draft_status).not.toBe("accepted")
    })

    it("REV2-004: enforces hard upper/lower bounds and cross-field invariants on persisted book_optimization policy and queue", () => {
      const basePolicy = createBookOptimizationPresetPolicy("serial_threshold_repair")

      // 合法边界值必须全部通过
      const validAtBounds = {
        ...makeValidBookOptimization(),
        policy: {
          ...basePolicy,
          p0: { requireZeroErrors: true as const, factLockMode: "strict" as const },
          p1: { mode: "block" as const, maxSlopPenalty: 10, useDeAiSkill: true },
          p2: {
            enabled: true,
            targetMedianScore: 9.5,
            minDimensionScore: 5.0,
            dimensionFloors: { plot: 9.5, pacing: 5.0 },
          },
          maxRetriesPerChapter: BOOK_OPTIMIZATION_MAX_RETRIES_HARD_CAP,
          minGain: 2,
          maxChaptersPerRun: BOOK_OPTIMIZATION_MAX_CHAPTERS_HARD_CAP,
          executionOrder: "concurrent" as const,
          concurrency: BOOK_OPTIMIZATION_CONCURRENCY_MAX,
          extraInstruction: "a".repeat(BOOK_OPTIMIZATION_EXTRA_INSTRUCTION_MAX_LENGTH),
        },
        queue: Array.from({ length: BOOK_OPTIMIZATION_MAX_CHAPTERS_HARD_CAP }, (_, i) => i + 1),
      }
      const parsedValid = validateAndBackfillNovelSessionStatus(makeBaseStatus(validAtBounds))
      expect(parsedValid).not.toBeNull()
      expect(parsedValid?.book_optimization?.queue).toHaveLength(BOOK_OPTIMIZATION_MAX_CHAPTERS_HARD_CAP)
      expect(parsedValid?.book_optimization?.policy.concurrency).toBe(BOOK_OPTIMIZATION_CONCURRENCY_MAX)

      // 越界或违背跨字段不变式的持久化状态必须 fail-closed 拒绝
      const outOfBoundsCases: Array<{ label: string; value: Record<string, unknown> }> = [
        {
          label: "maxRetriesPerChapter=0",
          value: { ...makeValidBookOptimization(), policy: { ...basePolicy, maxRetriesPerChapter: 0 } },
        },
        {
          label: "maxRetriesPerChapter>3",
          value: { ...makeValidBookOptimization(), policy: { ...basePolicy, maxRetriesPerChapter: 4 } },
        },
        {
          label: "maxChaptersPerRun>60",
          value: { ...makeValidBookOptimization(), policy: { ...basePolicy, maxChaptersPerRun: 61 } },
        },
        {
          label: "concurrency>3",
          value: {
            ...makeValidBookOptimization(),
            policy: { ...basePolicy, executionOrder: "concurrent", concurrency: 4 },
          },
        },
        {
          label: "serial with concurrency>1",
          value: {
            ...makeValidBookOptimization(),
            policy: { ...basePolicy, executionOrder: "serial", concurrency: 2 },
          },
        },
        {
          label: "consistency_repair with concurrent",
          value: {
            ...makeValidBookOptimization(),
            policy: {
              ...basePolicy,
              p0: { requireZeroErrors: true, factLockMode: "consistency_repair" },
              executionOrder: "concurrent",
              concurrency: 2,
            },
          },
        },
        {
          label: "consistency_repair with concurrency>1",
          value: {
            ...makeValidBookOptimization(),
            policy: {
              ...basePolicy,
              p0: { requireZeroErrors: true, factLockMode: "consistency_repair" },
              executionOrder: "serial",
              concurrency: 2,
            },
          },
        },
        {
          label: "p1.maxSlopPenalty>10",
          value: {
            ...makeValidBookOptimization(),
            policy: { ...basePolicy, p1: { ...basePolicy.p1, maxSlopPenalty: 10.1 } },
          },
        },
        {
          label: "p1.maxSlopPenalty<0",
          value: {
            ...makeValidBookOptimization(),
            policy: { ...basePolicy, p1: { ...basePolicy.p1, maxSlopPenalty: -0.1 } },
          },
        },
        {
          label: "p2.targetMedianScore<6.0",
          value: {
            ...makeValidBookOptimization(),
            policy: { ...basePolicy, p2: { ...basePolicy.p2, targetMedianScore: 5.9, minDimensionScore: 5.5 } },
          },
        },
        {
          label: "p2.targetMedianScore>9.5",
          value: {
            ...makeValidBookOptimization(),
            policy: { ...basePolicy, p2: { ...basePolicy.p2, targetMedianScore: 9.6 } },
          },
        },
        {
          label: "p2.minDimensionScore<5.0",
          value: {
            ...makeValidBookOptimization(),
            policy: { ...basePolicy, p2: { ...basePolicy.p2, minDimensionScore: 4.9 } },
          },
        },
        {
          label: "p2.minDimensionScore>targetMedianScore",
          value: {
            ...makeValidBookOptimization(),
            policy: { ...basePolicy, p2: { ...basePolicy.p2, targetMedianScore: 7.5, minDimensionScore: 8.0 } },
          },
        },
        {
          label: "p2.dimensionFloors out of range",
          value: {
            ...makeValidBookOptimization(),
            policy: { ...basePolicy, p2: { ...basePolicy.p2, dimensionFloors: { plot: 10 } } },
          },
        },
        {
          label: "minGain>2",
          value: { ...makeValidBookOptimization(), policy: { ...basePolicy, minGain: 2.1 } },
        },
        {
          label: "extraInstruction>1200",
          value: {
            ...makeValidBookOptimization(),
            policy: { ...basePolicy, extraInstruction: "x".repeat(BOOK_OPTIMIZATION_EXTRA_INSTRUCTION_MAX_LENGTH + 1) },
          },
        },
        {
          label: "queue length > 60",
          value: {
            ...makeValidBookOptimization(),
            queue: Array.from({ length: BOOK_OPTIMIZATION_MAX_CHAPTERS_HARD_CAP + 1 }, (_, i) => i + 1),
          },
        },
      ]

      for (const testCase of outOfBoundsCases) {
        expect(
          validateAndBackfillNovelSessionStatus(makeBaseStatus(testCase.value)),
          `expected rejection for ${testCase.label}`,
        ).toBeNull()
      }
    })

    it("REV2-034: validates perChapter before/after snapshots via shared bookOptimizationGateSnapshotSchema", () => {
      const validSnap = {
        p0Passed: true,
        p0ErrorCount: 0,
        p1Passed: true,
        p1ErrorCount: 0,
        slopPenalty: 1.2,
        slopPer1k: 0.5,
        slopHitCount: 1,
        p2Passed: true,
        p2Evaluated: true,
        overallPassed: true,
        failedReasons: [],
        weakestDimensions: [],
      }
      const validWithSnaps = {
        ...makeValidBookOptimization(),
        perChapter: {
          "1": {
            status: "ready",
            attempts: 1,
            retriesUsed: 1,
            before: { ...validSnap, overallPassed: false },
            after: validSnap,
          },
        },
      }
      expect(validateAndBackfillNovelSessionStatus(makeBaseStatus(validWithSnaps))).not.toBeNull()

      const invalidWithBadSnap = {
        ...makeValidBookOptimization(),
        perChapter: {
          "1": {
            status: "ready",
            attempts: 1,
            retriesUsed: 1,
            after: { ...validSnap, p0ErrorCount: -2 },
          },
        },
      }
      expect(validateAndBackfillNovelSessionStatus(makeBaseStatus(invalidWithBadSnap))).toBeNull()
    })
  })

  describe("DISC-006: de_ai_batch Zod schema guard in novelSessionStatusLoadSchema", () => {
    function makeBaseStatusWithDeAi(deAiBatch?: unknown): Record<string, unknown> {
      return {
        schema_version: "1",
        session_id: "sess-deai",
        source: "deep_chapter_generation",
        created_at: "2026-12-11T00:00:00.000Z",
        updated_at: "2026-12-11T00:00:00.000Z",
        status: "completed",
        active_step_index: null,
        current_task: {
          task_id: "t1",
          conversation_id: "c1",
          user_request: "de-ai",
          checkpoint_stage: "completed",
          status: "completed",
        },
        draft: {
          draft_id: "d1",
          file_path: "",
          draft_status: "accepted",
          updated_at: "2026-12-11T00:00:00.000Z",
        },
        decision_gates: makePassingGates(),
        evidence_refs: [],
        ...(deAiBatch !== undefined ? { de_ai_batch: deAiBatch } : {}),
      }
    }

    function makeValidDeAiBatch(): Record<string, unknown> {
      return {
        schemaVersion: DE_AI_BATCH_SCHEMA,
        batchId: "de-ai-batch-1",
        phase: "paused",
        concurrency: 3,
        genre: "玄幻",
        startedAt: "2026-12-11T00:00:00.000Z",
        updatedAt: "2026-12-11T00:01:00.000Z",
        queue: [1, 2, DE_AI_BATCH_MAX_CHAPTER_NUMBER],
        perChapter: {
          "1": {
            status: "ready",
            attempts: 1,
            dualPassScore: 18.5,
            draftPath: "/p/.novel/de-ai-batch-drafts/1.json",
            selfCheckSummary: "ok",
            preserveMissing: [],
            updatedAt: "2026-12-11T00:01:00.000Z",
          },
          [String(DE_AI_BATCH_MAX_CHAPTER_NUMBER)]: {
            status: "failed",
            attempts: 3,
            lastError: "timeout",
          },
        },
        echoSignatures: {
          "1": {
            paragraphBuckets: [1, 2, 0, 0],
            sentenceLengthHash: 12345,
            transitionDensityBucket: 1,
            length: 420,
            ngramHashes: [11, 22],
          },
        },
      }
    }

    it("accepts valid DeAiBatchState at bounds and rejects malformed or out-of-bounds shapes", () => {
      const valid = validateAndBackfillNovelSessionStatus(makeBaseStatusWithDeAi(makeValidDeAiBatch()))
      expect(valid).not.toBeNull()
      expect(valid?.de_ai_batch?.batchId).toBe("de-ai-batch-1")
      expect(valid?.de_ai_batch?.concurrency).toBe(3)
      expect(valid?.de_ai_batch?.perChapter[1]?.status).toBe("ready")

      const validAtConcurrencyBounds = [DE_AI_BATCH_MIN_CONCURRENCY, DE_AI_BATCH_MAX_CONCURRENCY]
      for (const concurrency of validAtConcurrencyBounds) {
        expect(
          validateAndBackfillNovelSessionStatus(
            makeBaseStatusWithDeAi({ ...makeValidDeAiBatch(), concurrency }),
          ),
        ).not.toBeNull()
      }

      const malformedCases: Array<{ label: string; value: unknown }> = [
        { label: "null", value: null },
        { label: "string", value: "corrupt" },
        { label: "wrong schemaVersion", value: { ...makeValidDeAiBatch(), schemaVersion: "de-ai-batch/9.9" } },
        { label: "empty batchId", value: { ...makeValidDeAiBatch(), batchId: "" } },
        { label: "unknown phase", value: { ...makeValidDeAiBatch(), phase: "bogus" } },
        { label: "concurrency < min", value: { ...makeValidDeAiBatch(), concurrency: 0 } },
        { label: "concurrency > max", value: { ...makeValidDeAiBatch(), concurrency: DE_AI_BATCH_MAX_CONCURRENCY + 1 } },
        { label: "non-integer concurrency", value: { ...makeValidDeAiBatch(), concurrency: 2.5 } },
        { label: "queue not array", value: { ...makeValidDeAiBatch(), queue: "1,2" } },
        { label: "queue has 0", value: { ...makeValidDeAiBatch(), queue: [0] } },
        { label: "queue has negative", value: { ...makeValidDeAiBatch(), queue: [-1] } },
        { label: "queue has float", value: { ...makeValidDeAiBatch(), queue: [1.5] } },
        { label: "queue exceeds max chapter", value: { ...makeValidDeAiBatch(), queue: [DE_AI_BATCH_MAX_CHAPTER_NUMBER + 1] } },
        {
          label: "queue exceeds hard cap length",
          value: {
            ...makeValidDeAiBatch(),
            queue: Array.from({ length: DE_AI_BATCH_MAX_QUEUE_LENGTH + 1 }, (_, i) => i + 1),
          },
        },
        { label: "perChapter null", value: { ...makeValidDeAiBatch(), perChapter: null } },
        { label: "perChapter NaN key", value: { ...makeValidDeAiBatch(), perChapter: { NaN: { status: "ready", attempts: 1 } } } },
        { label: "perChapter traversal key", value: { ...makeValidDeAiBatch(), perChapter: { "../status": { status: "ready", attempts: 1 } } } },
        { label: "perChapter 0 key", value: { ...makeValidDeAiBatch(), perChapter: { "0": { status: "ready", attempts: 1 } } } },
        { label: "perChapter leading zero key", value: { ...makeValidDeAiBatch(), perChapter: { "01": { status: "ready", attempts: 1 } } } },
        {
          label: "perChapter > max chapter key",
          value: { ...makeValidDeAiBatch(), perChapter: { [String(DE_AI_BATCH_MAX_CHAPTER_NUMBER + 1)]: { status: "ready", attempts: 1 } } },
        },
        { label: "perChapter bogus status", value: { ...makeValidDeAiBatch(), perChapter: { "1": { status: "bogus", attempts: 1 } } } },
        { label: "perChapter negative attempts", value: { ...makeValidDeAiBatch(), perChapter: { "1": { status: "ready", attempts: -1 } } } },
        {
          label: "echoSignatures invalid key",
          value: {
            ...makeValidDeAiBatch(),
            echoSignatures: {
              NaN: { paragraphBuckets: [], sentenceLengthHash: 0, transitionDensityBucket: 0, length: 0, ngramHashes: [] },
            },
          },
        },
      ]

      for (const testCase of malformedCases) {
        expect(
          validateAndBackfillNovelSessionStatus(makeBaseStatusWithDeAi(testCase.value)),
          `expected fail-closed rejection for ${testCase.label}`,
        ).toBeNull()
      }
    })
  })
})
