// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest"
import { EMPTY_BOOK_RULES } from "@/lib/novel/canon"
import { emptyDecisionGates } from "@/lib/novel/chapter"
import type { ChapterDraft, NovelSessionStatus } from "@/lib/novel/control-plane"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
import { runDraftRecordReview } from "./draft-record-review-tool"
import type { MechanicalGateCompactReport } from "./mechanical-gate"

function makeCleanMechanicalReport(): MechanicalGateCompactReport {
  return {
    detailLevel: "compact",
    mechanicalOnly: true,
    semanticReviewCompleted: false,
    verdict: "mechanical_pass_pending_semantic",
    blockingGate: null,
    chapterNumber: 1,
    genre: null,
    bodySha256: "0".repeat(64),
    exclamationSplit: { narrationExclamations: 0, dialogueExclamations: 0, narrationChars: 100, dialogueChars: 0, narrationPerK: 0, dialoguePerK: 0, narrationExceeded: false, dialogueExceeded: false, warnings: [] },
    bodyStats: {
      rawChars: 100,
      bodyChars: 100,
      nonWhitespaceChars: 100,
      lineCount: 2,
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
      nextAction: "proceed_semantic_review",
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
  }
}

function makeStatus(overrides: Partial<NovelSessionStatus> = {}): NovelSessionStatus {
  return {
    schema_version: "1",
    session_id: "novel-20261201-000001",
    source: "deep_chapter_generation",
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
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
      updated_at: "2026-12-01T00:00:00Z",
    },
    decision_gates: emptyDecisionGates(),
    evidence_refs: [],
    ...overrides,
  }
}

const baseDraft: ChapterDraft = {
  id: "draft_1",
  chapterName: "第1章",
  content: "第一章正文内容。",
  createdAt: 100,
  status: "draft",
}

const absentBookRules = async () => ({ loaded: false, rules: EMPTY_BOOK_RULES })

describe("draft-record-review-tool: STD-W4-14 门控持久化开关与并发竞态守卫", () => {
  it("skipAdoptionGatePersistence=true 显式跳过 recordAdoptionGate；false 时即使注入 listDrafts 仍调用", async () => {
    const sha = await computeCheckpointDigest(baseDraft.content)
    const recordAdoptionGate = vi.fn(async () => {})
    let status: NovelSessionStatus | null = makeStatus()

    await runDraftRecordReview(
      "/proj",
      {
        draftId: baseDraft.id,
        expectedSha256: sha,
        gates: { consistency: "pass", anti_ai: "pass" },
      },
      {
        listDrafts: async () => [baseDraft],
        runMechanicalGate: async () => makeCleanMechanicalReport(),
        loadBookRules: absentBookRules,
        recordAdoptionGate,
        skipAdoptionGatePersistence: true,
        updateSessionStatus: async (_pp, mutator) => {
          status = await mutator(status)
          return status
        },
      },
    )
    expect(recordAdoptionGate).not.toHaveBeenCalled()
    expect(status?.draft.draft_status).toBe("ready")

    let status2: NovelSessionStatus | null = makeStatus()
    await runDraftRecordReview(
      "/proj",
      {
        draftId: baseDraft.id,
        expectedSha256: sha,
        gates: { consistency: "pass", anti_ai: "pass" },
      },
      {
        listDrafts: async () => [baseDraft],
        runMechanicalGate: async () => makeCleanMechanicalReport(),
        loadBookRules: absentBookRules,
        recordAdoptionGate,
        skipAdoptionGatePersistence: false,
        updateSessionStatus: async (_pp, mutator) => {
          status2 = await mutator(status2)
          return status2
        },
      },
    )
    expect(recordAdoptionGate).toHaveBeenCalledTimes(1)
    expect(recordAdoptionGate).toHaveBeenCalledWith("/proj", baseDraft, "passed")
  })

  it.each(["saved", "failed"] as const)(
    "在审校与 updateSessionStatus 之间并发流转为 %s 时抛出 DRAFT_CONFLICT 且绝不覆盖 status.json 与 adoptionGate",
    async (concurrentStatus) => {
      const sha = await computeCheckpointDigest(baseDraft.content)
      let currentDraft: ChapterDraft = { ...baseDraft }
      const persistedBefore = makeStatus({
        status: "completed",
        draft: {
          draft_id: baseDraft.id,
          file_path: "/proj/.qm-drafts/draft_1.md",
          draft_status: concurrentStatus === "saved" ? "accepted" : "rejected",
          updated_at: "2026-12-01T00:05:00Z",
          ...(concurrentStatus === "saved" ? { accepted_at: "2026-12-01T00:05:00Z" } : { rejected_at: "2026-12-01T00:05:00Z" }),
        },
      })
      const persistedSnapshot = structuredClone(persistedBefore)
      const recordAdoptionGate = vi.fn(async () => {})
      const updateSessionStatus = vi.fn(async (_pp: string, mutator: (s: NovelSessionStatus | null) => Promise<NovelSessionStatus | null> | NovelSessionStatus | null) => {
        return mutator(persistedBefore)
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
            listDrafts: async () => [currentDraft],
            loadBookRules: absentBookRules,
            runMechanicalGate: async () => {
              // 模拟机械门控执行期间草稿被并发采纳/丢弃
              currentDraft = { ...currentDraft, status: concurrentStatus }
              return makeCleanMechanicalReport()
            },
            recordAdoptionGate,
            skipAdoptionGatePersistence: false,
            updateSessionStatus,
          },
        ),
      ).rejects.toThrow(/DRAFT_CONFLICT/)

      expect(updateSessionStatus).not.toHaveBeenCalled()
      expect(recordAdoptionGate).not.toHaveBeenCalled()
      expect(persistedBefore).toEqual(persistedSnapshot)
    },
  )

  it("支持通过 readDraft 在写回前复验并发流转（草稿移除或正文变更同样阻断写回）", async () => {
    const sha = await computeCheckpointDigest(baseDraft.content)
    const updateSessionStatus = vi.fn()

    const readDraftMissing = vi
      .fn<() => Promise<ChapterDraft | null>>()
      .mockResolvedValueOnce(baseDraft)
      .mockResolvedValueOnce(null)
    await expect(
      runDraftRecordReview(
        "/proj",
        { draftId: baseDraft.id, expectedSha256: sha, gates: { consistency: "pass", anti_ai: "pass" } },
        {
          readDraft: readDraftMissing,
          loadBookRules: absentBookRules,
          runMechanicalGate: async () => makeCleanMechanicalReport(),
          skipAdoptionGatePersistence: true,
          updateSessionStatus,
        },
      ),
    ).rejects.toThrow(/DRAFT_CONFLICT/)
    expect(updateSessionStatus).not.toHaveBeenCalled()

    const readDraftEdited = vi
      .fn<() => Promise<ChapterDraft | null>>()
      .mockResolvedValueOnce(baseDraft)
      .mockResolvedValueOnce({ ...baseDraft, content: "并发改写正文" })
    await expect(
      runDraftRecordReview(
        "/proj",
        { draftId: baseDraft.id, expectedSha256: sha, gates: { consistency: "pass", anti_ai: "pass" } },
        {
          readDraft: readDraftEdited,
          loadBookRules: absentBookRules,
          runMechanicalGate: async () => makeCleanMechanicalReport(),
          skipAdoptionGatePersistence: true,
          updateSessionStatus,
        },
      ),
    ).rejects.toThrow(/DRAFT_CONFLICT/)
    expect(updateSessionStatus).not.toHaveBeenCalled()
  })

  it("锁内 status.json 已清空 draft_id 或已由并发流转至 accepted/rejected 时返回 null 不覆写且抛出 DRAFT_CONFLICT", async () => {
    const sha = await computeCheckpointDigest(baseDraft.content)

    const cases: NovelSessionStatus[] = [
      makeStatus({
        draft: {
          draft_id: "",
          file_path: "",
          draft_status: "pending",
          updated_at: "2026-12-01T00:05:00Z",
        },
      }),
      makeStatus({
        status: "completed",
        draft: {
          draft_id: baseDraft.id,
          file_path: "/proj/.qm-drafts/draft_1.md",
          draft_status: "accepted",
          updated_at: "2026-12-01T00:05:00Z",
          accepted_at: "2026-12-01T00:05:00Z",
          formal_chapter_path: "/proj/wiki/chapters/chapter-001.md",
        },
      }),
      makeStatus({
        status: "running",
        draft: {
          draft_id: "conv-live-chat",
          file_path: "/proj/.novel/drafts/conv-live-chat.json",
          draft_status: "pending",
          updated_at: "2026-12-01T00:05:00Z",
        },
        external_draft_states: {
          [baseDraft.id]: {
            draft_id: baseDraft.id,
            file_path: "/proj/.qm-drafts/draft_1.md",
            draft_status: "accepted",
            decision_gates: emptyDecisionGates(),
            updated_at: "2026-12-01T00:05:00Z",
            accepted_at: "2026-12-01T00:05:00Z",
          },
        },
      }),
    ]

    for (const existingState of cases) {
      let persisted = structuredClone(existingState)
      let mutatorReturned: NovelSessionStatus | null = existingState
      const recordAdoptionGate = vi.fn(async () => {})
      await expect(
        runDraftRecordReview(
          "/proj",
          { draftId: baseDraft.id, expectedSha256: sha, gates: { consistency: "pass", anti_ai: "pass" } },
          {
            listDrafts: async () => [baseDraft],
            loadBookRules: absentBookRules,
            runMechanicalGate: async () => makeCleanMechanicalReport(),
            recordAdoptionGate,
            skipAdoptionGatePersistence: false,
            updateSessionStatus: async (_pp, mutator) => {
              const next = await mutator(persisted)
              mutatorReturned = next
              if (next) persisted = next
              return next
            },
          },
        ),
      ).rejects.toThrow(/DRAFT_CONFLICT/)

      expect(mutatorReturned).toBeNull()
      expect(persisted).toEqual(existingState)
      // #216-2: 冲突抛错时零脏写 adoptionGate
      expect(recordAdoptionGate).not.toHaveBeenCalled()
    }
  })

  it("Wave A: 书规质量门槛强裁决未达标草稿为 quality=fail 并记录审稿轨迹，且不覆盖 P0 失败", async () => {
    const sha = await computeCheckpointDigest(baseDraft.content)
    const strictRules = {
      loaded: true,
      rules: {
        version: "1",
        prohibitions: [],
        allowedDeviations: [],
        minOverallScore: 8.5,
        minDimensionScore: 7.5,
        requireAllSixDimensions: true,
        blockReadyOnQualityWarning: true,
      },
    }
    let persisted: NovelSessionStatus | null = null
    const failRes = await runDraftRecordReview(
      "/proj",
      {
        draftId: baseDraft.id,
        expectedSha256: sha,
        gates: { consistency: "pass", anti_ai: "pass", quality: "warning" },
        overallScore: 8.0,
        dimensionScores: { pacing: 7.0 },
      },
      {
        listDrafts: async () => [baseDraft],
        runMechanicalGate: async () => makeCleanMechanicalReport(),
        loadBookRules: async () => strictRules as never,
        skipAdoptionGatePersistence: true,
        updateSessionStatus: async (_pp, mutator) => {
          persisted = await mutator(persisted)
          return persisted
        },
      },
    )
    expect(failRes.gates.quality).toBe("fail")
    expect(failRes.overallVerdict).toBe("fail")
    expect(failRes.autoArm.armed).toBe(false)
    expect(failRes.bookRulesAdjudication?.overriddenQualityToFail).toBe(true)
    expect(failRes.blockingIssues.some((msg) => msg.includes("[书规质量强裁决]"))).toBe(true)
    const savedStatus = persisted as NovelSessionStatus | null
    const historyKeys = Object.keys(savedStatus?.external_draft_review_history ?? {})
    expect(historyKeys).toHaveLength(1)
    expect(savedStatus?.external_draft_review_history?.[historyKeys[0]!]?.[0]).toMatchObject({
      round: 0,
      p0Passed: true,
      overallScore: 8.0,
    })

    // P0 失败时永不被覆盖，且 quality 同样按书规强裁决
    const p0FailRes = await runDraftRecordReview(
      "/proj",
      {
        draftId: baseDraft.id,
        expectedSha256: sha,
        gates: { consistency: "fail", anti_ai: "pass", quality: "pass" },
        overallScore: 7.2,
      },
      {
        listDrafts: async () => [baseDraft],
        runMechanicalGate: async () => makeCleanMechanicalReport(),
        loadBookRules: async () => strictRules as never,
        skipAdoptionGatePersistence: true,
        updateSessionStatus: async (_pp, mutator) => {
          persisted = await mutator(persisted)
          return persisted
        },
      },
    )
    expect(p0FailRes.gates.consistency).toBe("fail")
    expect(p0FailRes.blockingGate).toBe("consistency")
    expect(p0FailRes.gates.quality).toBe("fail")
    expect(p0FailRes.autoArm.armed).toBe(false)
    expect(p0FailRes.convergenceHint).toBeNull()
    expect(p0FailRes.recommendedAction).toBe("fix_p0_or_p1_blockers")
  })

  it("Wave D: 达标即停返回 threshold_met_stop_polishing 与 finalize_ready", async () => {
    const sha = await computeCheckpointDigest(baseDraft.content)
    const rules = {
      loaded: true,
      rules: {
        version: "1",
        prohibitions: [],
        allowedDeviations: [],
        minOverallScore: 8.5,
        blockReadyOnQualityWarning: false,
      },
    }
    let persisted: NovelSessionStatus | null = null
    const passRes = await runDraftRecordReview(
      "/proj",
      {
        draftId: baseDraft.id,
        expectedSha256: sha,
        gates: { consistency: "pass", anti_ai: "pass", quality: "warning" },
        overallScore: 8.9,
      },
      {
        listDrafts: async () => [baseDraft],
        runMechanicalGate: async () => makeCleanMechanicalReport(),
        loadBookRules: async () => rules as never,
        skipAdoptionGatePersistence: true,
        updateSessionStatus: async (_pp, mutator) => {
          persisted = await mutator(persisted)
          return persisted
        },
      },
    )
    expect(passRes.convergenceHint).toBe("threshold_met_stop_polishing")
    expect(passRes.recommendedAction).toBe("finalize_ready")
    expect(passRes.workflowHint).toContain("threshold_met_stop_polishing")
    const saved = persisted as NovelSessionStatus | null
    const hKeys = Object.keys(saved?.external_draft_review_history ?? {})
    expect(saved?.external_draft_review_history?.[hKeys[0]!]?.[0]).toMatchObject({
      p0Passed: true,
      p1Passed: true,
      qualityVerdict: "warning",
      minorP2Only: true,
    })
  })

  it("#216-2: 持久化 style07Immersion 到 external_draft_states 与 review_history，且 recordAdoptionGate 严格在 updateSessionStatus 成功后落盘", async () => {
    const sha = await computeCheckpointDigest(baseDraft.content)
    const callOrder: string[] = []
    let persisted: NovelSessionStatus | null = makeStatus()
    const style07 = {
      emotionalArc: true,
      sensoryAnchor: true,
      readerQuestion: true,
      notes: "雨声感官锚点充分",
    }

    const res = await runDraftRecordReview(
      "/proj",
      {
        draftId: baseDraft.id,
        expectedSha256: sha,
        gates: { consistency: "pass", anti_ai: "pass", quality: "pass" },
        overallScore: 9.1,
        style07Immersion: style07,
      },
      {
        listDrafts: async () => [baseDraft],
        loadBookRules: absentBookRules,
        runMechanicalGate: async () => makeCleanMechanicalReport(),
        skipAdoptionGatePersistence: false,
        updateSessionStatus: async (_pp, mutator) => {
          callOrder.push("updateSessionStatus")
          persisted = await mutator(persisted)
          return persisted
        },
        recordAdoptionGate: async () => {
          callOrder.push("recordAdoptionGate")
        },
      },
    )

    expect(res.style07Immersion).toEqual(style07)
    expect(callOrder).toEqual(["updateSessionStatus", "recordAdoptionGate"])

    const savedExt = persisted?.external_draft_states?.[baseDraft.id] as Record<string, unknown> | undefined
    expect(savedExt?.style07_immersion).toEqual(style07)

    const historyKeys = Object.keys(persisted?.external_draft_review_history ?? {})
    expect(historyKeys).toHaveLength(1)
    const historyEntry = persisted?.external_draft_review_history?.[historyKeys[0]!]?.[0] as Record<string, unknown> | undefined
    expect(historyEntry?.style07Immersion).toEqual(style07)
  })

  it("#216-2: 书规损坏（loadError）或读取抛错严格 Fail-Closed 阻断，零写入 status.json 与 adoptionGate", async () => {
    const sha = await computeCheckpointDigest(baseDraft.content)
    const updateSpy = vi.fn()
    const gateSpy = vi.fn()

    await expect(
      runDraftRecordReview(
        "/proj",
        {
          draftId: baseDraft.id,
          expectedSha256: sha,
          gates: { consistency: "pass", anti_ai: "pass", quality: "pass" },
          overallScore: 9.5,
        },
        {
          listDrafts: async () => [baseDraft],
          runMechanicalGate: async () => makeCleanMechanicalReport(),
          loadBookRules: async () => ({
            loaded: false,
            rules: EMPTY_BOOK_RULES,
            loadError: "书籍规则 JSON 损坏：Unexpected token",
          }),
          updateSessionStatus: updateSpy,
          recordAdoptionGate: gateSpy,
          skipAdoptionGatePersistence: false,
        },
      ),
    ).rejects.toThrow(/BOOK_RULES_LOAD_FAILED/)

    await expect(
      runDraftRecordReview(
        "/proj",
        {
          draftId: baseDraft.id,
          expectedSha256: sha,
          gates: { consistency: "pass", anti_ai: "pass", quality: "pass" },
        },
        {
          listDrafts: async () => [baseDraft],
          runMechanicalGate: async () => makeCleanMechanicalReport(),
          loadBookRules: async () => {
            throw new Error("EACCES: permission denied")
          },
          updateSessionStatus: updateSpy,
          recordAdoptionGate: gateSpy,
          skipAdoptionGatePersistence: false,
        },
      ),
    ).rejects.toThrow(/BOOK_RULES_LOAD_FAILED/)

    expect(updateSpy).not.toHaveBeenCalled()
    expect(gateSpy).not.toHaveBeenCalled()
  })

  it("#216-2: 复审提分清除旧维度 issues，且双门失败与 quality=warning 正确分桶保存", async () => {
    const sha = await computeCheckpointDigest(baseDraft.content)
    let persisted: NovelSessionStatus | null = makeStatus({
      dimension_results: {
        pacing: {
          dimensionKey: "pacing",
          score: 4.0,
          status: "error",
          summary: "旧版节奏拖沓",
          thinking: "",
          issues: [{
            dimensionKey: "pacing",
            severity: "error",
            type: "pacing",
            message: "旧错误残留",
            evidence: "第2段节奏停滞",
            relatedMemory: "",
            suggestion: "压缩铺垫直入冲突",
          }],
        },
      },
    })

    // 1) consistency + anti_ai 同时失败：两门均分到各自阻断项
    await runDraftRecordReview(
      "/proj",
      {
        draftId: baseDraft.id,
        expectedSha256: sha,
        gates: { consistency: "fail", anti_ai: "fail", quality: "warning" },
        blockingIssues: [
          "[机械P0阻断] 时间线错乱",
          "[机械P1阻断] AI 模板句超标",
          "[STYLE-07 沉浸门控] 结尾缺少悬念钩子",
        ],
      },
      {
        listDrafts: async () => [baseDraft],
        loadBookRules: absentBookRules,
        runMechanicalGate: async () => makeCleanMechanicalReport(),
        skipAdoptionGatePersistence: true,
        updateSessionStatus: async (_pp, mutator) => {
          persisted = await mutator(persisted)
          return persisted
        },
      },
    )
    expect(persisted?.decision_gates.consistency.repair_suggestions).toEqual(["[机械P0阻断] 时间线错乱"])
    expect(persisted?.decision_gates.anti_ai.repair_suggestions).toEqual(["[机械P1阻断] AI 模板句超标"])
    expect(persisted?.decision_gates.quality.repair_suggestions).toEqual(["[STYLE-07 沉浸门控] 结尾缺少悬念钩子"])

    // 2) 复审提分至 9.0 且 quality=warning：清除 pacing 旧 error issues，且保留 warning 建议
    await runDraftRecordReview(
      "/proj",
      {
        draftId: baseDraft.id,
        expectedSha256: sha,
        gates: { consistency: "pass", anti_ai: "pass", quality: "warning" },
        dimensionScores: { pacing: 9.0 },
        blockingIssues: ["收束节奏可再紧 10%"],
      },
      {
        listDrafts: async () => [baseDraft],
        loadBookRules: absentBookRules,
        runMechanicalGate: async () => makeCleanMechanicalReport(),
        skipAdoptionGatePersistence: true,
        updateSessionStatus: async (_pp, mutator) => {
          persisted = await mutator(persisted)
          return persisted
        },
      },
    )
    expect(persisted?.dimension_results?.pacing?.status).toBe("pass")
    expect(persisted?.dimension_results?.pacing?.issues).toEqual([])
    expect(persisted?.decision_gates.quality.repair_suggestions).toEqual(["收束节奏可再紧 10%"])
  })
})
