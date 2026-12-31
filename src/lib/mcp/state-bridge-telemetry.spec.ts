// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { AssertLeaseWritableResult, ChapterDraft } from "@/lib/novel/control-plane"
import type { StateBridgeDeps, StateRequestPayload, StateResponse } from "./state-bridge-types"

const mockedMetaHandler = vi.hoisted(() => vi.fn<
  (payload: StateRequestPayload, deps: StateBridgeDeps) => Promise<StateResponse>
>())

vi.mock("./state-bridge-meta-handlers", () => ({
  handleMetaAndL9Op: (payload: StateRequestPayload, deps: StateBridgeDeps) =>
    mockedMetaHandler(payload, deps),
}))

import { dispatchStateRequest } from "./state-bridge-handlers"
import { extractTelemetryOutcomeAndGates } from "./state-bridge-telemetry"

type TelemetryInput = Parameters<NonNullable<StateBridgeDeps["recordPipelineTelemetry"]>>[1]

function makeDraft(overrides: Partial<ChapterDraft> = {}): ChapterDraft {
  return {
    id: "draft_20261229_uuid_abc",
    chapterName: "第42章 寒夜问罪.md",
    content: "正文内容",
    createdAt: 1_700_000_000_000,
    status: "draft",
    ...overrides,
  }
}

function makeDeps(overrides: Partial<StateBridgeDeps> = {}): StateBridgeDeps {
  return {
    readProjectPath: () => "/books/demo",
    loadStatus: async () => null,
    listChapters: async () => [],
    readFileText: async () => "",
    readSetting: () => null,
    writeSetting: async (_k, v) => v,
    startPipeline: () => ({ ok: false, error: "unused" }),
    startPipelineBatch: () => ({ ok: false, error: "unused" }),
    startDirectorAdvance: () => ({ ok: false, error: "unused" }),
    startOutlineGeneration: () => ({ ok: false, error: "unused" }),
    upsertCharacter: async () => ({ name: "x", role: "supporting", path: "/books/demo/wiki/entities/x.md" }),
    readPipeline: () => null,
    writeChapterDraft: async () => ({
      draftId: "draft_1",
      chapterName: "第1章.md",
      path: "/books/demo/.qm-drafts/draft_1.md",
      chars: 10,
    }),
    resolveFormalPath: () => ({ kind: "chapter", path: "/books/demo/wiki/chapters/第1章.md" }),
    assertLeaseWritable: async (_pp, input) => ({
      ok: true,
      leaseEnforced: false,
      resource: input.resource,
    }),
    ...overrides,
  }
}

function conflictLease(resource: string, holder = "other-agent"): AssertLeaseWritableResult {
  return {
    ok: false,
    code: "LEASE_CONFLICT",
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
  }
}

describe("state-bridge-telemetry & gateway leases (Issues #148, #150)", () => {
  beforeEach(() => {
    mockedMetaHandler.mockReset()
  })

  it("extractTelemetryOutcomeAndGates 精确读取 MechanicalGateReport 与 DraftRecordReviewResult 真实字段", () => {
    // 1) MechanicalGateCompactReport / MechanicalGateReport: verdict + blockingGate + summary.p0ErrorCount/p1ErrorCount + issues
    const mechFail = extractTelemetryOutcomeAndGates("gate-check-mechanical", {
      ok: true,
      value: {
        verdict: "fail",
        blockingGate: "mechanical_gate_p0",
        summary: { p0ErrorCount: 2, p1ErrorCount: 1 },
        issues: [
          { code: "era_anachronism", severity: "error", priority: "P0" },
          { code: "minor_style", severity: "warn", priority: "P2" },
        ],
      },
    })
    expect(mechFail.outcome).toBe("fail")
    expect(mechFail.blockingGates).toEqual(["era_anachronism", "mechanical_gate_p0"])

    const mechPass = extractTelemetryOutcomeAndGates("gate-check-mechanical", {
      ok: true,
      value: {
        verdict: "pass",
        summary: { p0ErrorCount: 0, p1ErrorCount: 0 },
        issues: [],
      },
    })
    expect(mechPass).toEqual({ outcome: "pass", blockingGates: [] })

    // 2) DraftRecordReviewResult: overallVerdict / blockingGate / gates / recommendedAction
    const revFail = extractTelemetryOutcomeAndGates("draft-record-review", {
      ok: true,
      value: {
        overallVerdict: "fail",
        blockingGate: "consistency",
        gates: { consistency: "fail", anti_ai: "pass", quality: "pass" },
        recommendedAction: "fix_p0_or_p1_blockers",
      },
    })
    expect(revFail).toEqual({ outcome: "fail", blockingGates: ["blind_review_consistency"] })

    const revRework = extractTelemetryOutcomeAndGates("draft-record-review", {
      ok: true,
      value: {
        overallVerdict: "warning",
        gates: { consistency: "pass", anti_ai: "pass", quality: "warning" },
        recommendedAction: "continue_polish",
      },
    })
    expect(revRework).toEqual({ outcome: "rework", blockingGates: ["blind_review_rework"] })

    const revManual = extractTelemetryOutcomeAndGates("draft-record-review", {
      ok: true,
      value: {
        overallVerdict: "manual_review",
        recommendedAction: "manual_decision_required",
      },
    })
    expect(revManual).toEqual({ outcome: "rework", blockingGates: ["blind_review_manual_review"] })

    const revPass = extractTelemetryOutcomeAndGates("draft-record-review", {
      ok: true,
      value: {
        overallVerdict: "pass",
        gates: { consistency: "pass", anti_ai: "pass", quality: "pass" },
        recommendedAction: "finalize_ready",
      },
    })
    expect(revPass).toEqual({ outcome: "pass", blockingGates: [] })
  })

  it("dispatchStateRequest 抛错（LEASE_CONFLICT / DRAFT_SHA256_MISMATCH / HARD_FUSE_LIMIT_EXCEEDED）仍经 finally 落盘遥测，并支持 UUID draftId 反查章号", async () => {
    const recorded: TelemetryInput[] = []
    const uuidDraft = makeDraft({ id: "draft_uuid_9f3c2a", chapterName: "第42章 寒夜问罪.md" })

    const recordPipelineTelemetry = vi.fn(async (_pp: string, ev: TelemetryInput) => {
      recorded.push(ev)
      return {} as never
    })

    // 1) draft-patch 抛 DRAFT_SHA256_MISMATCH，通过 deps.readDraft 反查到第 42 章
    await expect(
      dispatchStateRequest(
        {
          id: "r1",
          op: "draft-patch",
          params: {
            draftId: uuidDraft.id,
            expectedSha256: "a".repeat(64),
            edits: [{ oldText: "旧句", newText: "新句" }],
          },
        },
        makeDeps({
          readDraft: async (_pp, id) => (id === uuidDraft.id ? uuidDraft : null),
          draftPatch: async () => {
            throw new Error("DRAFT_SHA256_MISMATCH: expected sha differs")
          },
          recordPipelineTelemetry,
        }),
        async () => [],
      ),
    ).rejects.toThrow("DRAFT_SHA256_MISMATCH")

    // 2) draft-write 抛 HARD_FUSE_LIMIT_EXCEEDED
    await expect(
      dispatchStateRequest(
        { id: "r2", op: "draft-write", params: { chapterName: "第43章 风雪夜归.md", content: "正文" } },
        makeDeps({
          writeChapterDraft: async () => {
            throw new Error("HARD_FUSE_LIMIT_EXCEEDED: 超过 5 轮上限")
          },
          recordPipelineTelemetry,
        }),
        async () => [],
      ),
    ).rejects.toThrow("HARD_FUSE_LIMIT_EXCEEDED")

    // 3) draft-record-review 通过 fallbackListDrafts 反查 UUID draftId 章号，且成功落盘真实 overallVerdict
    const revRes = await dispatchStateRequest(
      { id: "r3", op: "draft-record-review", params: { draftId: uuidDraft.id } },
      makeDeps({
        draftRecordReview: async () => ({
          overallVerdict: "fail",
          blockingGate: "anti_ai",
          recommendedAction: "fix_p0_or_p1_blockers",
        }),
        recordPipelineTelemetry,
      }),
      async () => [uuidDraft],
    )
    expect(revRes.ok).toBe(true)

    // 4) chapter_commit_bundle 抛 LEASE_CONFLICT
    mockedMetaHandler.mockRejectedValueOnce(new Error("LEASE_CONFLICT: chapter:44 held by writer-2"))
    await expect(
      dispatchStateRequest(
        { id: "r4", op: "chapter_commit_bundle", params: { chapterNumber: 44 } },
        makeDeps({ recordPipelineTelemetry }),
        async () => [],
      ),
    ).rejects.toThrow("LEASE_CONFLICT")

    expect(recorded).toHaveLength(4)
    expect(recorded[0]).toMatchObject({
      chapterNumber: 42,
      stage: "patch",
      outcome: "fail",
      blockingGates: ["DRAFT_SHA256_MISMATCH"],
    })
    expect(recorded[1]).toMatchObject({
      chapterNumber: 43,
      stage: "draft",
      outcome: "fail",
      blockingGates: ["HARD_FUSE_LIMIT_EXCEEDED"],
    })
    expect(recorded[2]).toMatchObject({
      chapterNumber: 42,
      stage: "blind_review",
      outcome: "fail",
      blockingGates: ["blind_review_anti_ai"],
    })
    expect(recorded[3]).toMatchObject({
      chapterNumber: 44,
      stage: "commit",
      outcome: "fail",
      blockingGates: ["LEASE_CONFLICT"],
    })
  })

  it("网关层为 planning/canon 写操作强制租约校验（含 #148 snapshot-backfill-legacy-facts），dryRun=true 预览放行", async () => {
    const emptyDrafts = async () => []
    mockedMetaHandler.mockImplementation(async (payload) => ({
      ok: true,
      value: { dispatchedOp: payload.op, dryRun: payload.params?.dryRun ?? null },
    }))

    // #148: snapshot-backfill-legacy-facts 在 canon 租约被他人持有时拒写
    await expect(
      dispatchStateRequest(
        { id: "bf-1", op: "snapshot-backfill-legacy-facts", params: {} },
        makeDeps({
          assertLeaseWritable: async (_pp, input) =>
            input.resource === "canon" && input.holder !== "canon-owner"
              ? conflictLease("canon", "canon-owner")
              : { ok: true, leaseEnforced: true, resource: input.resource },
        }),
        emptyDrafts,
      ),
    ).rejects.toThrow("LEASE_CONFLICT")
    expect(mockedMetaHandler).not.toHaveBeenCalled()

    // 匹配 holder 后放行并正确路由至 handleMetaAndL9Op
    const bfOk = await dispatchStateRequest(
      { id: "bf-2", op: "snapshot-backfill-legacy-facts", params: { leaseHolder: "canon-owner" } },
      makeDeps({
        assertLeaseWritable: async (_pp, input) =>
          input.resource === "canon" && input.holder === "canon-owner"
            ? { ok: true, leaseEnforced: true, resource: input.resource }
            : conflictLease(input.resource, "canon-owner"),
      }),
      emptyDrafts,
    )
    expect(bfOk).toEqual({
      ok: true,
      value: { dispatchedOp: "snapshot-backfill-legacy-facts", dryRun: null },
    })
    expect(mockedMetaHandler).toHaveBeenCalledTimes(1)

    // planning.reanchor_outline / link_causal_chain / world.upsert_topology / canon.auto_supersede_plan
    const blockedCases: StateRequestPayload[] = [
      { id: "p1", op: "planning.reanchor_outline", params: { dryRun: false } },
      { id: "p2", op: "planning.link_causal_chain", params: { action: "add_edge" } },
      { id: "p3", op: "world.upsert_topology", params: { nodes: [] } },
      { id: "c1", op: "canon.auto_supersede_plan", params: { dryRun: false } },
    ]
    for (const req of blockedCases) {
      await expect(
        dispatchStateRequest(
          req,
          makeDeps({
            assertLeaseWritable: async (_pp, input) => conflictLease(input.resource, "locked-owner"),
          }),
          emptyDrafts,
        ),
      ).rejects.toThrow("LEASE_CONFLICT")
    }

    // dryRun=true 预览不触发租约拦截
    const previewChecks = vi.fn(async (_pp: string, input: { resource: string }) =>
      conflictLease(input.resource, "locked-owner"),
    )

    const rPreview = await dispatchStateRequest(
      { id: "p-dry", op: "planning.reanchor_outline", params: { dryRun: true } },
      makeDeps({ assertLeaseWritable: previewChecks }),
      emptyDrafts,
    )
    expect(rPreview).toEqual({
      ok: true,
      value: { dispatchedOp: "planning.reanchor_outline", dryRun: true },
    })

    const cPreview = await dispatchStateRequest(
      { id: "c-dry", op: "canon.auto_supersede_plan", params: { dryRun: true } },
      makeDeps({ assertLeaseWritable: previewChecks }),
      emptyDrafts,
    )
    expect(cPreview).toEqual({
      ok: true,
      value: { dispatchedOp: "canon.auto_supersede_plan", dryRun: true },
    })
    expect(previewChecks).not.toHaveBeenCalled()
  })

  it("Issue #207-4: extractTelemetryOutcomeAndGates 识别 StateResponse.ok=true 但 value.ok=false 的回滚失败，绝不误记为 pass", () => {
    const rolledBackWithCode = extractTelemetryOutcomeAndGates("chapter_commit_bundle", {
      ok: true,
      value: {
        ok: false,
        rolledBack: true,
        error: "SNAPSHOT_SANITY_BLOCKED: 第 12 章快照异常",
      },
    })
    expect(rolledBackWithCode).toEqual({
      outcome: "fail",
      blockingGates: ["SNAPSHOT_SANITY_BLOCKED"],
    })

    const rolledBackNoCode = extractTelemetryOutcomeAndGates("chapter_commit_bundle", {
      ok: true,
      value: {
        ok: false,
        rolledBack: true,
        error: "磁盘写入中断",
      },
    })
    expect(rolledBackNoCode).toEqual({
      outcome: "fail",
      blockingGates: ["chapter_commit_bundle_rolled_back"],
    })

    const partialFail = extractTelemetryOutcomeAndGates("chapter_commit_bundle", {
      ok: true,
      value: {
        ok: false,
        rolledBack: false,
        rollbackErrors: ["formal-chapter-restore: EACCES"],
      },
    })
    expect(partialFail).toEqual({
      outcome: "fail",
      blockingGates: ["chapter_commit_bundle_failed"],
    })
  })

  it("Issue #217-6: 批量 draft-accept 按涉及章节拆分耗时，轻微 typo patch 与超时/锁冲突不污染首过语义", async () => {
    const recorded: TelemetryInput[] = []
    const recordPipelineTelemetry = vi.fn(async (_pp: string, ev: TelemetryInput) => {
      recorded.push(ev)
      return {} as never
    })

    // 1) 批量 draft-accept（3 章），其中第 11 章失败，耗时按章节拆分而非全部归到 results[0]
    mockedMetaHandler.mockResolvedValueOnce({
      ok: true,
      value: {
        results: [
          { draftId: "d10", chapterNumber: 10, ok: true, durationMs: 120 },
          { draftId: "d11", chapterNumber: 11, ok: false, error: "CONSISTENCY_P0: 冲突", durationMs: 80 },
          { draftId: "d12", chapterNumber: 12, ok: true, durationMs: 100 },
        ],
      },
    })
    await dispatchStateRequest(
      {
        id: "batch-accept-1",
        op: "draft-accept",
        params: { draftIds: ["d10", "d11", "d12"] },
      },
      makeDeps({ recordPipelineTelemetry }),
      async () => [],
    )

    // 2) 单次轻微 typo draft-patch（仅 1 字差异）应标记 minorPatch=true
    const draft15 = makeDraft({ id: "draft_ch15", chapterName: "第15章 夜雨.md" })
    await dispatchStateRequest(
      {
        id: "typo-patch-1",
        op: "draft-patch",
        params: {
          draftId: draft15.id,
          expectedSha256: "b".repeat(64),
          edits: [{ oldText: "他推开旧木门走了进去", newText: "他推开新木门走了进去" }],
        },
      },
      makeDeps({
        readDraft: async (_pp, id) => (id === draft15.id ? draft15 : null),
        draftPatch: async () => ({ draftId: draft15.id, chapterNumber: 15 }),
        recordPipelineTelemetry,
      }),
      async () => [draft15],
    )

    // 3) 实质性改写 draft-patch 不应标记 minorPatch
    await dispatchStateRequest(
      {
        id: "real-patch-1",
        op: "draft-patch",
        params: {
          draftId: draft15.id,
          expectedSha256: "c".repeat(64),
          edits: [
            {
              oldText: "他缓缓起身，看向窗外漆黑的雨夜。",
              newText: "他猛地掀翻案几，长剑出鞘半寸，冷声质问门外的黑衣人为何截杀驿使。",
            },
          ],
        },
      },
      makeDeps({
        readDraft: async (_pp, id) => (id === draft15.id ? draft15 : null),
        draftPatch: async () => ({ draftId: draft15.id, chapterNumber: 15 }),
        recordPipelineTelemetry,
      }),
      async () => [draft15],
    )

    // 4) 超时/基础设施失败应标记 failureCategory="infra"
    await expect(
      dispatchStateRequest(
        { id: "timeout-1", op: "draft-write", params: { chapterName: "第16章.md", content: "正文" } },
        makeDeps({
          writeChapterDraft: async () => {
            throw new Error("ETIMEDOUT: state bridge request timed out")
          },
          recordPipelineTelemetry,
        }),
        async () => [],
      ),
    ).rejects.toThrow("ETIMEDOUT")

    expect(recorded).toHaveLength(6)
    expect(recorded[0]).toMatchObject({ chapterNumber: 10, stage: "commit", outcome: "pass", durationMs: 120 })
    expect(recorded[1]).toMatchObject({
      chapterNumber: 11,
      stage: "commit",
      outcome: "fail",
      durationMs: 80,
      blockingGates: ["CONSISTENCY_P0"],
    })
    expect(recorded[2]).toMatchObject({ chapterNumber: 12, stage: "commit", outcome: "pass", durationMs: 100 })
    expect(recorded[3]).toMatchObject({ chapterNumber: 15, stage: "patch", outcome: "pass", minorPatch: true })
    expect(recorded[4]).toMatchObject({ chapterNumber: 15, stage: "patch", outcome: "pass" })
    expect(recorded[4]?.minorPatch).toBeUndefined()
    expect(recorded[5]).toMatchObject({
      chapterNumber: 16,
      stage: "draft",
      outcome: "fail",
      failureCategory: "infra",
    })
  })

  it("Issue #217-6: 补齐 character-upsert 等 9 个规划/典藏写操作的租约保护（dryRun=true 放行）", async () => {
    const emptyDrafts = async () => []
    mockedMetaHandler.mockImplementation(async (payload) => ({
      ok: true,
      value: { dispatchedOp: payload.op },
    }))

    const guardedPlanningAndCanonOps: Array<{ req: StateRequestPayload; expectedResource: "planning" | "canon" }> = [
      { req: { id: "g1", op: "character-upsert", params: { name: "周守业", role: "protagonist", desire: "活下去", flaw: "多疑" } }, expectedResource: "planning" },
      { req: { id: "g2", op: "steward-character-write", params: { action: "upsert_custom_aura", name: "冷峻" } }, expectedResource: "planning" },
      { req: { id: "g3", op: "steward-review-write", params: { action: "update_anti_ai_rule", operation: "create" } }, expectedResource: "planning" },
      { req: { id: "g4", op: "steward-creative-write", params: { action: "upsert_writing_style_preset", name: "凌厉" } }, expectedResource: "planning" },
      { req: { id: "g5", op: "audit-resolve-chase-debt", params: { chapter: 10 } }, expectedResource: "planning" },
      { req: { id: "g6", op: "editorial.batch_unit_action", params: { action: "advance" } }, expectedResource: "planning" },
      { req: { id: "g7", op: "projection-rebuild-community-summary", params: {} }, expectedResource: "canon" },
      { req: { id: "g8", op: "projection-retry-failed", params: { dryRun: false } }, expectedResource: "canon" },
      { req: { id: "g9", op: "snapshot-prune-orphans", params: { dryRun: false } }, expectedResource: "canon" },
    ]

    for (const { req, expectedResource } of guardedPlanningAndCanonOps) {
      const seenResources: string[] = []
      await expect(
        dispatchStateRequest(
          req,
          makeDeps({
            assertLeaseWritable: async (_pp, input) => {
              seenResources.push(input.resource)
              return conflictLease(input.resource, "other-owner")
            },
          }),
          emptyDrafts,
        ),
      ).rejects.toThrow("LEASE_CONFLICT")
      expect(seenResources).toEqual([expectedResource])
    }

    // dryRun=true 预览放行 projection-retry-failed 与 snapshot-prune-orphans
    const previewChecks = vi.fn(async (_pp: string, input: { resource: string }) =>
      conflictLease(input.resource, "other-owner"),
    )
    await dispatchStateRequest(
      { id: "g8-dry", op: "projection-retry-failed", params: { dryRun: true } },
      makeDeps({ assertLeaseWritable: previewChecks }),
      emptyDrafts,
    )
    await dispatchStateRequest(
      { id: "g9-dry", op: "snapshot-prune-orphans", params: { dryRun: true } },
      makeDeps({ assertLeaseWritable: previewChecks }),
      emptyDrafts,
    )
    expect(previewChecks).not.toHaveBeenCalled()
  })
})
