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
    inspectContext: async () => ({}),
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
})
