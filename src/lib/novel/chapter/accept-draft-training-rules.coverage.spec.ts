// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest"
import { BLIND_CONTINUATION_PROMOTED_FROM, type PendingTrainingRuleCandidate } from "../pipeline/continuation-training"
import type { BoundedReplanDraft } from "../review/edit-impact-analyzer"
import {
  applyPostAcceptProposalResolution,
  applyReplanDraftToOutline,
  applyTrainingRuleReviewDecisions,
  computeJudgeHumanAgreement,
  computePostAcceptProposalSignature,
  extractAcceptedTrainingRulePack,
  extractCandidateWritingRulesFromAgreement,
  type CandidateWritingRulesDraft,
  type JudgeHumanAgreementReport,
  type PostAcceptProposalEntry,
} from "./accept-draft-training-rules"

function makePendingCandidate(id: string): PendingTrainingRuleCandidate {
  return {
    id,
    status: "pending",
    sourceChapter: 1,
    dimension: "style",
    pattern: "避免堆砌抽象形容词",
    directive: "改用具体动作和感官细节描写",
    confidence: 0.8,
    promotedFrom: BLIND_CONTINUATION_PROMOTED_FROM,
  }
}

describe("accept-draft-training-rules coverage", () => {
  it("computePostAcceptProposalSignature covers null empty entries and all fallback branches", () => {
    expect(computePostAcceptProposalSignature({})).toBeNull()
    expect(
      computePostAcceptProposalSignature({
        chapterNumber: Number.NaN,
        replanDraft: { items: [null, []] },
        candidateWritingRules: { rules: [123] },
        continuationTrainingRules: ["invalid"],
      }),
    ).toBeNull()

    expect(computePostAcceptProposalSignature({ formalChapterPath: "wiki\\chapters\\ch1.md" })).toBe(
      JSON.stringify(["wiki/chapters/ch1.md", "", [], []]),
    )
    expect(computePostAcceptProposalSignature({ chapterNumber: 5 })).toBe(
      JSON.stringify(["", "5", [], []]),
    )
    expect(
      computePostAcceptProposalSignature({
        replanDraft: {
          items: [
            {},
            { chapterNumber: 2, action: "replan_outline", reason: "r", affectedEntities: ["b", 1, "a"] },
          ],
        },
      }),
    ).toBe(JSON.stringify(["", "", ["2:replan_outline:r:a,b", ":::"], []]))

    expect(
      computePostAcceptProposalSignature({
        candidateWritingRules: { rules: [{}] },
      }),
    ).toBe(JSON.stringify(["", "", [], [":"]]))

    const trainingSig = computePostAcceptProposalSignature({
      continuationTrainingRules: [
        {},
        { category: "cat-1", rule: "rule-1" },
        { ruleText: "rule-text-1" },
        { summary: "summary-1" },
        { id: "id-1", dimension: "voice", pattern: "pat-1", directive: "dir-1", status: "pending" },
      ],
    })
    expect(trainingSig).toBe(
      JSON.stringify([
        "",
        "",
        [],
        [],
        [
          "::::",
          "::rule-text-1::",
          "::summary-1::",
          ":cat-1:rule-1::",
          "id-1:voice:pat-1:dir-1:pending",
        ],
      ]),
    )
  })

  it("computeJudgeHumanAgreement ignores whitespace-only quoted spans", () => {
    const report = computeJudgeHumanAgreement(
      [{ message: "提示", evidence: "「   」" }],
      { before: "第一段原文。", after: "第一段改写。" },
    )
    expect(report.totalFindings).toBe(1)
    expect(report.agreedCount).toBe(0)
  })

  it("extractCandidateWritingRulesFromAgreement covers empty type fallback, minSupport skip, and empty matchedAnchors", () => {
    const agreement: JudgeHumanAgreementReport = {
      totalFindings: 3,
      agreedCount: 3,
      overriddenCount: 0,
      agreementRate: 1,
      hasHumanEdits: true,
      removedSegments: [],
      addedSegments: [],
      unflaggedHumanEdits: [],
      items: [
        { message: "警告：节奏拖沓", type: "", severity: "warning", agreed: true, matchedAnchors: [], reason: "ok" },
        { message: "提示：过渡生硬", type: "", severity: "warning", agreed: true, matchedAnchors: [], reason: "ok" },
        { message: "单条样本", type: "rare", severity: "warning", agreed: true, matchedAnchors: ["线索A"], reason: "ok" },
      ],
    }

    const draft = extractCandidateWritingRulesFromAgreement(agreement, { minSupport: 2 })
    expect(draft.rules).toHaveLength(1)
    expect(draft.rules[0]?.category).toBe("general")
    expect(draft.rules[0]?.rationale).not.toContain("命中线索")
  })

  it("applyTrainingRuleReviewDecisions handles legacy pending and non-pending replanDraft status", () => {
    const replanItem: BoundedReplanDraft["items"][number] = {
      chapterNumber: 3,
      action: "recheck_continuity",
      reason: "sync",
      affectedEntities: ["主角"],
      suggestedPrompts: [],
    }
    const baseReplan: BoundedReplanDraft = {
      status: "pending_draft",
      draftOnly: true,
      riskLevel: "low",
      totalStaleChapters: 1,
      boundedCount: 1,
      truncated: false,
      items: [replanItem],
      summary: "s",
    }
    const entries: PostAcceptProposalEntry[] = [
      {
        id: "p-legacy-pending",
        status: "pending_review",
        draftOnly: true,
        createdAt: "2026-01-01T00:00:00Z",
        replanDraft: { ...baseReplan, status: "pending" as BoundedReplanDraft["status"] },
        continuationTrainingRules: [makePendingCandidate("r1")],
      },
      {
        id: "p-resolved-replan",
        status: "pending_review",
        draftOnly: true,
        createdAt: "2026-01-01T00:00:00Z",
        replanDraft: { ...baseReplan, status: "applied" as BoundedReplanDraft["status"] },
        continuationTrainingRules: [makePendingCandidate("r2")],
      },
    ]

    const out = applyTrainingRuleReviewDecisions(entries, { acceptIds: ["r1", "r2"] })
    expect(out.nextEntries?.[0]?.status).toBe("pending_review")
    expect(out.nextEntries?.[1]?.status).toBe("reviewed")
  })

  it("#196.3 解锁混合提案 reviewed 态，覆盖全拒/部分采纳/纯 candidateWritingRules 并并入 RulePack 与 hasAcceptedTrainingRules", () => {
    const replanDraft: BoundedReplanDraft = {
      status: "pending_draft",
      draftOnly: true,
      riskLevel: "medium",
      totalStaleChapters: 1,
      boundedCount: 1,
      truncated: false,
      items: [
        {
          chapterNumber: 5,
          action: "replan_outline",
          reason: "第3章改写了赤铜虎符归属",
          affectedEntities: ["林渊", "赤铜虎符"],
          suggestedPrompts: ["调整第5章亮牌桥段"],
        },
      ],
      summary: "下游 1 章受影响",
    }
    const candidateRules: CandidateWritingRulesDraft = {
      status: "pending",
      draftOnly: true,
      targetLayer: "pending_writing_rules",
      agreementRate: 0.9,
      createdFromFindings: 2,
      rules: [
        {
          ruleId: "cand-style-1",
          status: "pending",
          category: "anti_ai_human_preference",
          ruleText: "减少总结腔与模板转折词",
          rationale: "人工删除命中",
          confidence: 0.85,
          supportCount: 2,
          sourceTypes: ["human_unflagged_edit"],
        },
        {
          ruleId: "cand-pacing-2",
          status: "pending",
          category: "pacing",
          ruleText: "冲突段落压缩环境铺垫",
          rationale: "判官命中",
          confidence: 0.78,
          supportCount: 1,
          sourceTypes: ["pacing"],
        },
      ],
    }

    // 1) 混合提案：部分采纳 + 明确处理 replanDraft → 解锁 reviewed 且 accepted candidateWritingRules 进入 rulePack
    const mixedEntry: PostAcceptProposalEntry = {
      id: "mixed-1",
      status: "pending_review",
      draftOnly: true,
      createdAt: "2026-12-01T00:00:00Z",
      chapterNumber: 3,
      kind: "mixed_post_accept",
      replanDraft,
      candidateWritingRules: candidateRules,
      continuationTrainingRules: [makePendingCandidate("tr-1")],
    }
    const partialOut = applyTrainingRuleReviewDecisions([mixedEntry], {
      acceptIds: ["tr-1", "cand-style-1"],
      rejectCandidateRuleIds: ["cand-pacing-2"],
      resolveReplanDraft: "applied",
    })
    expect(partialOut.nextEntries?.[0]?.status).toBe("reviewed")
    expect(partialOut.nextEntries?.[0]?.candidateWritingRules?.status).toBe("reviewed")
    expect(partialOut.result.rulePack.rules.map((r) => r.id)).toEqual(["tr-1", "cand-style-1"])
    expect(
      applyPostAcceptProposalResolution(partialOut.nextEntries!, { action: "prune" }).result
        .preservedAcceptedRuleEntries,
    ).toBe(1)

    // 2) 纯 candidateWritingRules 条目：全拒 → reviewed 且不进入 rulePack，prune 可安全清理
    const pureCandEntry: PostAcceptProposalEntry = {
      id: "pure-cand-reject",
      status: "pending_review",
      draftOnly: true,
      createdAt: "2026-12-01T00:00:00Z",
      candidateWritingRules: candidateRules,
    }
    const allRejectOut = applyTrainingRuleReviewDecisions([pureCandEntry], {
      resolveCandidateRules: "reject",
    })
    expect(allRejectOut.nextEntries?.[0]?.status).toBe("reviewed")
    expect(allRejectOut.result.rulePack.rules).toHaveLength(0)
    expect(
      applyPostAcceptProposalResolution(allRejectOut.nextEntries!, { action: "prune" }).result
        .preservedAcceptedRuleEntries,
    ).toBe(0)

    // 3) applyPostAcceptProposalResolution accept 同步采纳 candidateWritingRules 并被 prune 永久保护
    const resolved = applyPostAcceptProposalResolution([pureCandEntry], {
      action: "accept",
      ids: ["pure-cand-reject"],
    })
    expect(resolved.nextEntries?.[0]?.status).toBe("reviewed")
    expect(resolved.nextEntries?.[0]?.candidateWritingRules?.status).toBe("accepted")
    expect(extractAcceptedTrainingRulePack(resolved.nextEntries!).rules.map((r) => r.id)).toEqual([
      "cand-style-1",
      "cand-pacing-2",
    ])
    const pruned = applyPostAcceptProposalResolution(resolved.nextEntries!, { action: "prune" })
    expect(pruned.result.preservedAcceptedRuleEntries).toBe(1)
    expect(pruned.result.prunedCount).toBe(0)
  })

  it("#196.3 applyReplanDraftToOutline 强制 confirmed: true 守卫并在确认后原子写回大纲", async () => {
    const replanDraft: BoundedReplanDraft = {
      status: "pending_draft",
      draftOnly: true,
      riskLevel: "high",
      totalStaleChapters: 1,
      boundedCount: 1,
      truncated: false,
      items: [
        {
          chapterNumber: 6,
          action: "replan_outline",
          reason: "主角提前获得密令",
          affectedEntities: ["密令"],
          suggestedPrompts: ["改写第6章潜入动机"],
        },
      ],
      summary: "需重规划第6章",
    }

    await expect(
      applyReplanDraftToOutline({
        projectPath: "/proj",
        replanDraft,
        confirmed: false,
      }),
    ).rejects.toThrow(/Draft-first/)

    const writeFileAtomic = vi.fn(async () => {})
    const createDirectory = vi.fn(async () => {})
    const res = await applyReplanDraftToOutline({
      projectPath: "/proj",
      replanDraft,
      confirmed: true,
      sourceChapterNumber: 3,
      deps: {
        fileExists: async (p) => p.endsWith("总大纲.md"),
        readFile: async () => "# 总大纲\n\n## 第1卷",
        writeFileAtomic,
        createDirectory,
      },
    })
    expect(res).toEqual({
      ok: true,
      outlinePath: "/proj/wiki/outlines/总大纲.md",
      appliedItemCount: 1,
    })
    expect(writeFileAtomic).toHaveBeenCalledTimes(1)
    expect(writeFileAtomic).toHaveBeenCalledWith(
      "/proj/wiki/outlines/总大纲.md",
      expect.stringContaining("后续章节重规划修订（第3章修改联动）"),
    )
    expect(writeFileAtomic).toHaveBeenCalledWith(
      "/proj/wiki/outlines/总大纲.md",
      expect.stringContaining("第6章 [replan_outline]：主角提前获得密令"),
    )
  })
})
