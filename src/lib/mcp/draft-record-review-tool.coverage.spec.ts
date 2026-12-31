// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import { EMPTY_BOOK_RULES } from "@/lib/novel/canon"
import { emptyDecisionGates } from "@/lib/novel/chapter"
import type { ChapterDraft, NovelSessionStatus } from "@/lib/novel/control-plane"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
import { SIX_REVIEW_DIMENSION_ORDER } from "@/lib/novel/review"
import type { MechanicalGateCompactReport } from "./mechanical-gate"

const mocked = vi.hoisted(() => ({
  recordDraftAdoptionGate: vi.fn(async () => {}),
  runMechanicalGateForMcp: vi.fn(),
}))

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    recordDraftAdoptionGate: mocked.recordDraftAdoptionGate,
  }
})

vi.mock("./mechanical-gate", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./mechanical-gate")>()
  return {
    ...actual,
    runMechanicalGateForMcp: mocked.runMechanicalGateForMcp,
  }
})

import { runDraftRecordReview } from "./draft-record-review-tool"

const VALID_SHA = "b".repeat(64)
const absentBookRules = async () => ({ loaded: false, rules: EMPTY_BOOK_RULES })

function makeMechanicalReport(
  overrides: Partial<MechanicalGateCompactReport> = {},
): MechanicalGateCompactReport {
  return {
    detailLevel: "compact",
    mechanicalOnly: true,
    semanticReviewCompleted: false,
    verdict: "mechanical_pass_pending_semantic",
    blockingGate: null,
    chapterNumber: 1,
    genre: null,
    bodySha256: "0".repeat(64),
    exclamationSplit: { narrationExclamations: 0, dialogueExclamations: 0, narrationChars: 20, dialogueChars: 0, narrationPerK: 0, dialoguePerK: 0, narrationExceeded: false, dialogueExceeded: false, warnings: [] },
    bodyStats: {
      rawChars: 20,
      bodyChars: 20,
      nonWhitespaceChars: 20,
      lineCount: 1,
      lengthSpec: { targetChars: 3000, minChars: 2000, draftMaxChars: 4200, maxOutputTokens: 6000 },
      lengthStatus: "ok",
    },
    summary: {
      verdict: "mechanical_pass_pending_semantic",
      blockingGate: null,
      p0ErrorCount: 0,
      p0WarningCount: 0,
      p1ErrorCount: 0,
      p1WarningCount: 0,
      p2Status: "pending",
      nextAction: "proceed_to_p2_semantic_review",
    },
    issues: [],
    issuesTotalCount: 0,
    issuesFilteredCount: 0,
    issuesTruncated: false,
    issueCategorySummary: {},
    pinpointHits: [],
    pinpointTotalCount: 0,
    pinpointTruncated: false,
    metricsSummary: {
      slopPenalty: 0,
      slopClassification: "clean",
      cavityPatternPenalty: 0,
      humanizerCavityScore: 0,
      overCorrectionFlagCount: 0,
      repeatedActionCount: 0,
      chorusHitCount: 0,
      silentStretchCount: 0,
      statisticalWarningCount: 0,
      avoidWordHitCount: 0,
      bookRulesLoaded: false,
      bookRulesVerdict: "comply",
      bookRulesFindingCount: 0,
    },
    workflowHint: "ok",
    meta: { llmCalls: 0, diskWrites: 0, note: "mock" },
    ...overrides,
  }
}

function makeStatus(overrides: Partial<NovelSessionStatus> = {}): NovelSessionStatus {
  return {
    schema_version: "1",
    session_id: "novel-20261208-000001",
    source: "deep_chapter_generation",
    created_at: "2026-12-08T00:00:00Z",
    updated_at: "2026-12-08T00:00:00Z",
    status: "running",
    active_step_index: 2,
    current_task: {
      task_id: "tsk-1",
      conversation_id: "conv-1",
      user_request: "写第1章",
      chapter_number: 1,
      checkpoint_stage: "after_draft",
      status: "running",
    },
    draft: {
      draft_id: "draft_1",
      file_path: "/proj/.qm-drafts/draft_1.md",
      draft_status: "pending",
      updated_at: "2026-12-08T00:00:00Z",
    },
    decision_gates: emptyDecisionGates(),
    evidence_refs: [],
    ...overrides,
  }
}

const baseDraft: ChapterDraft = {
  id: "draft_1",
  chapterName: "第1章",
  content: "第一章测试正文。",
  createdAt: 1000,
  status: "draft",
}

beforeEach(() => {
  vi.clearAllMocks()
  mocked.runMechanicalGateForMcp.mockResolvedValue(makeMechanicalReport())
})

describe("draft-record-review-tool — 参数校验覆盖", () => {
  it("拒绝非法 draftId、expectedSha256、gates、评分、summary、blockingIssues、reviewerRole 与 autoArmEnabled", async () => {
    const validGates = { consistency: "pass", anti_ai: "pass" }
    const base = { draftId: "draft_1", expectedSha256: VALID_SHA, gates: validGates }
    const dimKey = SIX_REVIEW_DIMENSION_ORDER[0]!

    await expect(runDraftRecordReview("/proj", { ...base, draftId: "bad id!" })).rejects.toThrow("draftId")
    await expect(runDraftRecordReview("/proj", { ...base, expectedSha256: "short" })).rejects.toThrow("expectedSha256")
    await expect(runDraftRecordReview("/proj", { ...base, gates: null })).rejects.toThrow("对象参数 gates")
    await expect(runDraftRecordReview("/proj", { ...base, gates: [] })).rejects.toThrow("对象参数 gates")
    await expect(runDraftRecordReview("/proj", { ...base, gates: { ...validGates, extra: "pass" } })).rejects.toThrow("未知键")
    await expect(runDraftRecordReview("/proj", { ...base, gates: { consistency: "bad", anti_ai: "pass" } })).rejects.toThrow("gates.consistency")
    await expect(runDraftRecordReview("/proj", { ...base, gates: { consistency: "pass", anti_ai: "bad" } })).rejects.toThrow("gates.anti_ai")
    await expect(runDraftRecordReview("/proj", { ...base, gates: { ...validGates, quality: "bad" } })).rejects.toThrow("gates.quality")
    await expect(runDraftRecordReview("/proj", { ...base, overallScore: 11 })).rejects.toThrow("overallScore")
    await expect(runDraftRecordReview("/proj", { ...base, dimensionScores: [] })).rejects.toThrow("dimensionScores 必须是对象")
    await expect(runDraftRecordReview("/proj", { ...base, dimensionScores: { [dimKey]: -1 } })).rejects.toThrow("0..10")
    await expect(runDraftRecordReview("/proj", { ...base, summary: 123 })).rejects.toThrow("summary 必须是字符串")
    await expect(runDraftRecordReview("/proj", { ...base, summary: "s".repeat(4001) })).rejects.toThrow("4000")
    await expect(runDraftRecordReview("/proj", { ...base, blockingIssues: "bad" })).rejects.toThrow("blockingIssues")
    await expect(runDraftRecordReview("/proj", { ...base, blockingIssues: Array.from({ length: 51 }, () => "x") })).rejects.toThrow("blockingIssues")
    await expect(runDraftRecordReview("/proj", { ...base, reviewerRole: "   " })).rejects.toThrow("reviewerRole")
    await expect(runDraftRecordReview("/proj", { ...base, reviewerRole: "r".repeat(65) })).rejects.toThrow("reviewerRole")
    await expect(runDraftRecordReview("/proj", { ...base, autoArmEnabled: "yes" })).rejects.toThrow("autoArmEnabled")
  })
})

describe("draft-record-review-tool — 机械门控覆写、维度分合并、状态槽位与默认依赖覆盖", () => {
  it("覆盖草稿缺失、并发消失（listDrafts 路径）、跳过机械门控、warning 建议与默认 nowIso/recordAdoptionGate", async () => {
    const sha = await computeCheckpointDigest(baseDraft.content)

    await expect(
      runDraftRecordReview(
        "/proj",
        { draftId: "missing", expectedSha256: sha, gates: { consistency: "not_evaluated", anti_ai: "not_evaluated" } },
        { listDrafts: async () => [] },
      ),
    ).rejects.toThrow("找不到草稿")

    // 无 pass 门控时跳过机械门控，且第二次 listDrafts 返回空触发 DRAFT_CONFLICT
    const listConflict = vi.fn<() => Promise<ChapterDraft[]>>()
      .mockResolvedValueOnce([baseDraft])
      .mockResolvedValueOnce([])
    await expect(
      runDraftRecordReview(
        "/proj",
        {
          draftId: baseDraft.id,
          expectedSha256: sha,
          gates: { consistency: "not_evaluated", anti_ai: "not_evaluated", quality: "warning" },
          blockingIssues: ["节奏微缓"],
          summary: "   ",
        },
        {
          listDrafts: listConflict,
          loadBookRules: absentBookRules,
          nowIso: undefined,
          skipAdoptionGatePersistence: false,
          recordAdoptionGate: undefined,
          updateSessionStatus: async (_pp, mutator) => mutator(null),
        },
      ),
    ).rejects.toThrow("DRAFT_CONFLICT")
    expect(mocked.runMechanicalGateForMcp).not.toHaveBeenCalled()
    // #216-2: 冲突抛错时严禁抢先脏写 adoptionGate
    expect(mocked.recordDraftAdoptionGate).not.toHaveBeenCalled()
  })

  it("覆盖机械门控 P0/P1 空 issues 计数回退、p0/p1ErrorCount=0 回退 length、continuityMeta 与重复阻断去重", async () => {
    const sha = await computeCheckpointDigest(baseDraft.content)

    // 1. p0ErrorCount/p1ErrorCount > 0 但 issues 为空 -> 默认回退文案 + 显式 runMechanicalGate: undefined 走默认 runner
    mocked.runMechanicalGateForMcp.mockResolvedValueOnce(
      makeMechanicalReport({
        summary: {
          verdict: "fail",
          blockingGate: "consistency",
          p0ErrorCount: 2,
          p0WarningCount: 0,
          p1ErrorCount: 1,
          p1WarningCount: 0,
          p2Status: "pending",
          nextAction: "fix_p0_consistency_then_recheck",
        },
        issues: [],
      }),
    )
    let st1: NovelSessionStatus | null = null
    const res1 = await runDraftRecordReview(
      "/proj",
      {
        draftId: baseDraft.id,
        expectedSha256: sha,
        gates: { consistency: "pass", anti_ai: "pass", quality: "warning" },
        blockingIssues: ["需润色"],
        summary: "   ",
      },
      {
        listDrafts: async () => [baseDraft],
        loadBookRules: absentBookRules,
        runMechanicalGate: undefined,
        updateSessionStatus: async (_pp, mutator) => {
          st1 = await mutator(st1)
          return st1
        },
      },
    )
    expect(res1.gates.consistency).toBe("fail")
    expect(res1.gates.anti_ai).toBe("fail")
    expect(res1.summary).toBeNull()
    expect(res1.blockingIssues.some((m) => m.includes("检测到 2 项 P0"))).toBe(true)
    expect(res1.blockingIssues.some((m) => m.includes("检测到 1 项 P1"))).toBe(true)

    // 2. summary errorCount=0 但 issues 含 P0(带 continuityMeta) + P1，且 blockingIssues 已含重复文案
    const p0Msg = "[机械P0阻断] 时间线冲突"
    const p1Msg = "[机械P1阻断] AI 腔过重"
    let st2: NovelSessionStatus | null = null
    const res2 = await runDraftRecordReview(
      "/proj",
      {
        draftId: baseDraft.id,
        expectedSha256: sha,
        gates: { consistency: "pass", anti_ai: "pass" },
        blockingIssues: [p0Msg, p1Msg],
      },
      {
        listDrafts: async () => [baseDraft],
        loadBookRules: absentBookRules,
        runMechanicalGate: async () =>
          makeMechanicalReport({
            issues: [
              {
                gate: "consistency",
                priority: "P0",
                severity: "error",
                type: "continuity",
                message: "时间线冲突",
                evidence: "第1章",
                suggestion: "修正时间",
                continuityMeta: { chapter: 1, subtype: "timeline" },
              } as MechanicalGateCompactReport["issues"][number],
              {
                gate: "anti_ai",
                priority: "P1",
                severity: "error",
                type: "style",
                message: "AI 腔过重",
                evidence: "仿佛",
                suggestion: "删改",
              } as MechanicalGateCompactReport["issues"][number],
            ],
          }),
        updateSessionStatus: async (_pp, mutator) => {
          st2 = await mutator(st2)
          return st2
        },
      },
    )
    expect(res2.blockingIssues).toEqual([p0Msg, p1Msg])
    expect(res2.workflowHint).toContain("1 项 P0")
    expect(res2.workflowHint).toContain("1 项 P1")
  })

  it("覆盖无章号草稿 manual_review、dimensionScores 三档阈值与 prev 合并，及 init/external/rebind 三路径", async () => {
    const [d0, d1, d2, d3] = SIX_REVIEW_DIMENSION_ORDER
    const noNumDraft: ChapterDraft = {
      id: "draft_nonum",
      chapterName: "番外无编号",
      content: "番外正文。",
      createdAt: 1000,
      status: "draft",
    }
    const sha = await computeCheckpointDigest(noNumDraft.content)
    const gateSpy = vi.fn(async () => {})

    // 1. initReviewStatusForDraft (existing=null) + 四档分值（对齐 dimension-result-scoring: 9->pass, 7->low, 6->medium, 4->error）+ summary=null
    let stInit: NovelSessionStatus | null = null
    const initRes = await runDraftRecordReview(
      "/proj",
      {
        draftId: noNumDraft.id,
        expectedSha256: sha,
        gates: { consistency: "pass", anti_ai: "pass" },
        dimensionScores: { [d0!]: 9, [d1!]: 7, [d2!]: 6, [d3!]: 4 },
      },
      {
        listDrafts: async () => [noNumDraft],
        loadBookRules: absentBookRules,
        recordAdoptionGate: gateSpy,
        updateSessionStatus: async (_pp, mutator) => {
          stInit = await mutator(stInit)
          return stInit
        },
      },
    )
    expect(initRes.chapterNumber).toBeNull()
    expect(gateSpy).toHaveBeenCalledWith("/proj", noNumDraft, "manual_review")
    expect(stInit!.dimension_results?.[d0!]?.status).toBe("pass")
    expect(stInit!.dimension_results?.[d1!]?.status).toBe("low")
    expect(stInit!.dimension_results?.[d2!]?.status).toBe("medium")
    expect(stInit!.dimension_results?.[d3!]?.status).toBe("error")

    // 2. updateMatchingPrimaryDraftStatus: prev 存在时分别覆盖有/无 summary，且保留 prevEntry.accepted_at / formal_chapter_path
    const prevExtEntry = {
      draft_id: noNumDraft.id,
      file_path: "/proj/.qm-drafts/draft_nonum.md",
      chapter_name: noNumDraft.chapterName,
      target_key: "番外无编号",
      draft_status: "pending" as const,
      decision_gates: emptyDecisionGates(),
      updated_at: "2026-12-08T00:00:00Z",
      accepted_at: "2026-12-07T00:00:00Z",
      formal_chapter_path: "/proj/wiki/chapters/番外.md",
      dimension_results: stInit!.dimension_results,
    }
    let stMatch: NovelSessionStatus | null = makeStatus({
      draft: {
        draft_id: noNumDraft.id,
        file_path: "/proj/.qm-drafts/draft_nonum.md",
        draft_status: "pending",
        updated_at: "2026-12-08T00:00:00Z",
      },
      dimension_results: stInit!.dimension_results,
      external_draft_states: { [noNumDraft.id]: prevExtEntry },
    })
    await runDraftRecordReview(
      "/proj",
      {
        draftId: noNumDraft.id,
        expectedSha256: sha,
        gates: { consistency: "not_evaluated", anti_ai: "not_evaluated" },
        dimensionScores: { [d0!]: 8.5 },
        summary: "复审评语",
      },
      {
        listDrafts: async () => [noNumDraft],
        loadBookRules: absentBookRules,
        updateSessionStatus: async (_pp, mutator) => {
          stMatch = await mutator(stMatch)
          return stMatch
        },
      },
    )
    expect(stMatch!.dimension_results?.[d0!]?.summary).toBe("复审评语")
    expect(stMatch!.external_draft_states?.[noNumDraft.id]?.accepted_at).toBe("2026-12-07T00:00:00Z")
    expect(stMatch!.external_draft_states?.[noNumDraft.id]?.formal_chapter_path).toBe("/proj/wiki/chapters/番外.md")

    await runDraftRecordReview(
      "/proj",
      {
        draftId: noNumDraft.id,
        expectedSha256: sha,
        gates: { consistency: "not_evaluated", anti_ai: "not_evaluated" },
        dimensionScores: { [d0!]: 8.8 },
      },
      {
        listDrafts: async () => [noNumDraft],
        loadBookRules: absentBookRules,
        updateSessionStatus: async (_pp, mutator) => {
          stMatch = await mutator(stMatch)
          return stMatch
        },
      },
    )
    expect(stMatch!.dimension_results?.[d0!]?.score).toBe(8.8)

    // 3. updateExternalDraftStateOnly（主槽为运行中 Chat .novel/drafts/ 会话）带 dimensionScores
    let stChat: NovelSessionStatus | null = makeStatus({
      status: "running",
      draft: {
        draft_id: "chat_draft_9",
        file_path: "/proj/.novel/drafts/chat_draft_9.md",
        draft_status: "pending",
        updated_at: "2026-12-08T00:00:00Z",
      },
    })
    const extRes = await runDraftRecordReview(
      "/proj",
      {
        draftId: noNumDraft.id,
        expectedSha256: sha,
        gates: { consistency: "not_evaluated", anti_ai: "not_evaluated" },
        dimensionScores: { [d1!]: 8 },
      },
      {
        listDrafts: async () => [noNumDraft],
        loadBookRules: absentBookRules,
        updateSessionStatus: async (_pp, mutator) => {
          stChat = await mutator(stChat)
          return stChat
        },
      },
    )
    expect(extRes.statusJsonReason).toBe("updated_external_draft_state")
    expect(stChat!.external_draft_states?.[noNumDraft.id]?.dimension_results?.[d1!]?.score).toBe(8)

    // 4. rebindPrimaryDraftSlotStatus（主槽指向旧 .qm-drafts/ 草稿）带 dimensionScores
    let stRebind: NovelSessionStatus | null = makeStatus({
      draft: {
        draft_id: "old_qm_draft",
        file_path: "/proj/.qm-drafts/old_qm_draft.md",
        draft_status: "pending",
        updated_at: "2026-12-08T00:00:00Z",
      },
    })
    const rebindRes = await runDraftRecordReview(
      "/proj",
      {
        draftId: noNumDraft.id,
        expectedSha256: sha,
        gates: { consistency: "not_evaluated", anti_ai: "not_evaluated" },
        dimensionScores: { [d2!]: 6.5 },
      },
      {
        listDrafts: async () => [noNumDraft],
        loadBookRules: absentBookRules,
        updateSessionStatus: async (_pp, mutator) => {
          stRebind = await mutator(stRebind)
          return stRebind
        },
      },
    )
    expect(rebindRes.statusJsonReason).toBe("rebound_external_draft")
    expect(stRebind!.dimension_results?.[d2!]?.score).toBe(6.5)
  })

  it("覆盖独立 reviewer 全门 PASS 且 status=ready 时触发 verifiedAutoCommit 的成功、跳过与异常捕获分支", async () => {
    const sha = await computeCheckpointDigest(baseDraft.content)
    const runWithAutoCommit = async (
      maybeAutoCommit: NonNullable<Parameters<typeof runDraftRecordReview>[2]>["maybeAutoCommit"],
      callerProfile = "reviewer",
      reviewerRole = "reviewer",
    ) => {
      let st: NovelSessionStatus | null = null
      return runDraftRecordReview(
        "/proj",
        {
          draftId: baseDraft.id,
          expectedSha256: sha,
          gates: { consistency: "pass", anti_ai: "pass", quality: "pass" },
          autoArmEnabled: true,
          reviewerRole,
        },
        {
          callerProfile,
          listDrafts: async () => [baseDraft],
          loadBookRules: async () => ({ loaded: false, rules: null }) as never,
          maybeAutoCommit,
          updateSessionStatus: async (_pp, mutator) => {
            st = await mutator(st)
            return st
          },
        },
      )
    }

    // 1. 成功自动采纳：requiresHumanAccept=false，workflowHint 含自动采纳提示
    const okRes = await runWithAutoCommit(async () => ({
      attempted: true,
      committed: true,
      reason: "committed",
      formalChapterPath: "/proj/wiki/chapters/001.md",
      timelineSnapshotId: "ts-1",
      fileSnapshotId: "fs-1",
      stagedSnapshotCommitted: true,
    }))
    expect(okRes.verifiedAutoCommit?.committed).toBe(true)
    expect(okRes.requiresHumanAccept).toBe(false)
    expect(okRes.workflowHint).toContain("已通过项目级双门控验证自动采纳")

    // 2. 自动采纳被跳过（attempted: false）：requiresHumanAccept 保持 true
    const skipRes = await runWithAutoCommit(async () => ({
      attempted: false,
      committed: false,
      reason: "project_opt_in_disabled",
    }))
    expect(skipRes.verifiedAutoCommit?.reason).toBe("project_opt_in_disabled")
    expect(skipRes.requiresHumanAccept).toBe(true)

    // 3. 自动采纳内部抛错：安全捕获不污染 draft.record_review 主返回
    const errRes = await runWithAutoCommit(async () => {
      throw new Error("commit boom")
    })
    expect(errRes.verifiedAutoCommit?.committed).toBe(false)
    expect(errRes.verifiedAutoCommit?.reason).toContain("auto_commit_error:commit boom")

    // 4. 非 reviewer 调用方（full-legacy）不触发 maybeAutoCommit
    const spy = vi.fn()
    const nonReviewer = await runWithAutoCommit(spy, "full-legacy", "reviewer")
    expect(spy).not.toHaveBeenCalled()
    expect(nonReviewer.verifiedAutoCommit).toBeUndefined()
  })

  it("覆盖多轮 reviewHistory 排序与 statusConflictMessage 冲突抛错分支", async () => {
    const sha = await computeCheckpointDigest(baseDraft.content)
    const round2Draft: ChapterDraft = { ...baseDraft, revisionRound: 2 }
    let st: NovelSessionStatus | null = makeStatus({
      draft: {
        draft_id: baseDraft.id,
        file_path: "/proj/.qm-drafts/draft_1.md",
        draft_status: "pending",
        updated_at: "2026-12-08T00:00:00Z",
      },
      external_draft_review_history: {
        "chapter:1": [
          { round: 3, p0Passed: true, updatedAt: "2026-12-08T00:00:00Z" },
          { round: 1, p0Passed: false, updatedAt: "2026-12-07T00:00:00Z" },
        ],
      },
    })
    await runDraftRecordReview(
      "/proj",
      {
        draftId: round2Draft.id,
        expectedSha256: sha,
        gates: { consistency: "pass", anti_ai: "pass" },
        overallScore: 8.5,
      },
      {
        listDrafts: async () => [round2Draft],
        loadBookRules: absentBookRules,
        updateSessionStatus: async (_pp, mutator) => {
          st = await mutator(st)
          return st
        },
      },
    )
    const rounds = st!.external_draft_review_history?.["chapter:1"]?.map((x) => x.round)
    expect(rounds).toEqual([1, 2, 3])

    // 已采纳主槽且同 draft_id 不允许二次写回，应触发 statusConflictMessage 抛错
    const acceptedSt: NovelSessionStatus = makeStatus({
      status: "completed",
      draft: {
        draft_id: baseDraft.id,
        file_path: "/proj/.qm-drafts/draft_1.md",
        draft_status: "accepted",
        accepted_at: "2026-12-08T00:00:00Z",
        updated_at: "2026-12-08T00:00:00Z",
      },
    })
    await expect(
      runDraftRecordReview(
        "/proj",
        {
          draftId: baseDraft.id,
          expectedSha256: sha,
          gates: { consistency: "pass", anti_ai: "pass" },
        },
        {
          listDrafts: async () => [baseDraft],
          loadBookRules: absentBookRules,
          updateSessionStatus: async (_pp, mutator) => mutator(acceptedSt),
        },
      ),
    ).rejects.toThrow("DRAFT_CONFLICT")
  })
})
