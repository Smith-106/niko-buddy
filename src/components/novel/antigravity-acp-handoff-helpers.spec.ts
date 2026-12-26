// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import type { ChapterDraft } from "@/lib/novel/control-plane"
import type { AcpTranscriptItem } from "@/stores/antigravity-acp-store"
import {
  ACP_HANDOFF_ENVELOPE_MAX_BYTES,
  buildArchitectToWriterHandoffPrompt,
  buildReviewerComposerHandoffText,
  buildReviewerHandoffContextFromDrafts,
  buildWriterRevisionHandoffPrompt,
  extractLatestAssistantSummary,
  extractLatestPrepareId,
  pruneSavedDraftMapForTranscript,
  resolveEffectiveSlotProfileArg,
  resolveSessionSlotArg,
  summarizeDraftGateStatus,
} from "./antigravity-acp-handoff-helpers"

const buildReviewerHandoffPrompt = (
  ctx: Parameters<typeof buildReviewerComposerHandoffText>[0]["ctx"],
  lang: string,
) =>
  buildReviewerComposerHandoffText({
    ctx,
    lang,
    blindReviewMode: false,
    blindPackage: null,
  })
import { resolveStopReasonBadge } from "./antigravity-acp-view-sections"

const FORBIDDEN_WRITE_AND_LEGACY_TOOLS = [
  "chapter.write",
  "chapter.write_direct",
  "draft.patch",
  "draft.accept",
  "outline.write",
  "character.upsert",
  "character.list",
  "timeline.list",
  "snapshot.read",
]

describe("antigravity-acp-handoff-helpers", () => {
  it("extractLatestPrepareId extracts the latest valid prepareId from assistant text or tool titles and ignores user/placeholder entries", () => {
    const transcript: AcpTranscriptItem[] = [
      { id: "sys-1", role: "system", text: "Started" },
      { id: "usr-1", role: "user", text: "prepareId: user-ignored-999" },
      {
        id: "asst-1",
        role: "assistant",
        text: 'context.prepare_write returned {"prepareId": "prep-ch02-old"}',
      },
      {
        id: "asst-2",
        role: "assistant",
        text: "Draft ready. prepareId=prep_ch03_first then refined with prepare_id: `prep-ch03-latest`.",
      },
      {
        id: "asst-3",
        role: "assistant",
        text: "Placeholder prepareId: <prepareId> and prepareId: null should be ignored.",
      },
    ]
    expect(extractLatestPrepareId(transcript)).toBe("prep-ch03-latest")

    const toolTranscript: AcpTranscriptItem[] = [
      {
        id: "asst-t",
        role: "assistant",
        text: "Completed draft without inline id.",
        tools: [
          {
            id: "tc-1",
            title: "context.prepare_write (prepareId=prep-tool-77)",
            status: "completed",
          },
        ],
      },
    ]
    expect(extractLatestPrepareId(toolTranscript)).toBe("prep-tool-77")
    expect(extractLatestPrepareId([])).toBeNull()
  })

  it("summarizeDraftGateStatus maps all DraftGateStatus values, partial flag, and revisionRound in zh and en", () => {
    expect(summarizeDraftGateStatus(null, "zh")).toBeNull()

    const passedDraft = {
      adoptionGate: { status: "passed" as const },
      partial: false,
      revisionRound: 2,
    }
    expect(summarizeDraftGateStatus(passedDraft, "zh")).toContain("passed")
    expect(summarizeDraftGateStatus(passedDraft, "zh")).toContain("第 2 轮修订")
    expect(summarizeDraftGateStatus(passedDraft, "en")).toContain("passed")
    expect(summarizeDraftGateStatus(passedDraft, "en")).toContain("revision round 2")

    const blockedPartial = {
      adoptionGate: { status: "blocked" as const },
      partial: true,
      revisionRound: 1,
    }
    expect(summarizeDraftGateStatus(blockedPartial, "zh")).toContain("blocked")
    expect(summarizeDraftGateStatus(blockedPartial, "zh")).toContain("partial")
    expect(summarizeDraftGateStatus(blockedPartial, "en")).toContain("blocked")
    expect(summarizeDraftGateStatus(blockedPartial, "en")).toContain("partial")

    const unassessed = { adoptionGate: undefined, partial: undefined, revisionRound: undefined }
    expect(summarizeDraftGateStatus(unassessed, "zh")).toContain("unassessed")
    expect(summarizeDraftGateStatus(unassessed, "en")).toContain("unassessed")
  })

  it("buildReviewerHandoffPrompt produces deterministic zh/en read-only prompts with full context, fallback, skills guidance, gate priority, and zero write tools", () => {
    for (const lang of ["zh", "en"]) {
      const fullPrompt = buildReviewerHandoffPrompt(
        {
          draftId: "draft-ch05-abc",
          chapterName: "第5章 暗潮",
          prepareId: "prep-ch05-99",
          mechanicalGateSummary:
            lang === "zh" ? "机械门控阻断 (blocked)；第 1 轮修订" : "Mechanical gate blocked (blocked); revision round 1",
          attachedLocalMcp: true,
        },
        lang,
      )

      expect(fullPrompt).toContain("[RO]")
      expect(fullPrompt).toContain("draft-ch05-abc")
      expect(fullPrompt).toContain("第5章 暗潮")
      expect(fullPrompt).toContain("prep-ch05-99")
      expect(fullPrompt).toContain("blocked")
      expect(fullPrompt).toContain('draft.read({ draftId: "draft-ch05-abc" })')
      expect(fullPrompt).toContain(
        'gate.check_mechanical({ draftId: "draft-ch05-abc", detailLevel: "compact" })',
      )
      expect(fullPrompt).toContain('rules.get({ sections: ["bookRules"], compact: true })')
      expect(fullPrompt).toContain("canon.query")
      expect(fullPrompt).toContain("foreshadowing.list")
      expect(fullPrompt).toContain("character.read")
      expect(fullPrompt).toContain("outline.read")
      expect(fullPrompt).toContain("style.exemplars")
      expect(fullPrompt).toContain("chapter.search")
      expect(fullPrompt).toContain("skills.list")
      expect(fullPrompt).toContain("skills.get")
      expect(fullPrompt).toContain("Consistency(P0) > Anti-AI(P1) > Quality(P2)")

      for (const bad of FORBIDDEN_WRITE_AND_LEGACY_TOOLS) {
        expect(fullPrompt).not.toContain(bad)
      }

      // Minimal / no-draft + no-MCP fallback
      const minimalPrompt = buildReviewerHandoffPrompt({ attachedLocalMcp: false }, lang)
      expect(minimalPrompt).toContain("draft.list")
      expect(minimalPrompt).toContain("draft.read")
      expect(minimalPrompt).toContain('gate.check_mechanical({ draftId: "<draftId>", detailLevel: "compact" })')
      expect(minimalPrompt).toContain("Consistency(P0) > Anti-AI(P1) > Quality(P2)")
      expect(minimalPrompt).toMatch(/未挂载本地 MCP|Local MCP is not attached/)
      for (const bad of FORBIDDEN_WRITE_AND_LEGACY_TOOLS) {
        expect(minimalPrompt).not.toContain(bad)
      }
    }
  })

  it("supports slot arg resolution, profile resolution, selective saved-draft pruning, and latest pending draft selection", () => {
    expect(resolveSessionSlotArg("writer", undefined)).toBeUndefined()
    expect(resolveSessionSlotArg("writer", "writer")).toBeUndefined()
    expect(resolveSessionSlotArg("writer", "reviewer")).toBe("writer")
    expect(resolveSessionSlotArg("reviewer", "reviewer")).toBe("reviewer")
    expect(resolveSessionSlotArg("architect", "writer")).toBe("architect")

    expect(resolveEffectiveSlotProfileArg("writer", "writer-sub")).toBeUndefined()
    expect(resolveEffectiveSlotProfileArg("writer", "architect")).toBeUndefined()
    expect(resolveEffectiveSlotProfileArg("writer", "reviewer")).toBeUndefined()
    expect(resolveEffectiveSlotProfileArg("writer", "architect", true)).toBeUndefined()
    expect(resolveEffectiveSlotProfileArg("writer", "reviewer", true)).toBeUndefined()
    expect(resolveEffectiveSlotProfileArg("writer", "full-legacy")).toBeUndefined()
    expect(resolveEffectiveSlotProfileArg("writer", "full-legacy", false)).toBeUndefined()
    expect(resolveEffectiveSlotProfileArg("writer", "full-legacy", true)).toBe("full-legacy")
    expect(resolveEffectiveSlotProfileArg("reviewer", "writer-sub")).toBe("reviewer")
    expect(resolveEffectiveSlotProfileArg("reviewer", "full-legacy", true)).toBe("reviewer")
    expect(resolveEffectiveSlotProfileArg("architect", "writer-sub")).toBe("architect")
    expect(resolveEffectiveSlotProfileArg("architect", "full-legacy", true)).toBe("architect")

    const map = { "msg-w1": "ch01", "msg-r1": "ch02" }
    expect(pruneSavedDraftMapForTranscript(map, [{ id: "msg-r1" }])).toEqual({ "msg-w1": "ch01" })
    expect(pruneSavedDraftMapForTranscript(map, [])).toBe(map)

    const drafts: ChapterDraft[] = [
      { id: "d-old", chapterName: "第1章", content: "a", createdAt: 100, status: "draft" },
      { id: "d-saved", chapterName: "第2章", content: "b", createdAt: 300, status: "saved" },
      {
        id: "d-latest",
        chapterName: "第3章",
        content: "c",
        createdAt: 200,
        status: "draft",
        revisionRound: 2,
        adoptionGate: { status: "manual_review" },
      },
    ]
    const ctx = buildReviewerHandoffContextFromDrafts(
      drafts,
      [{ id: "a1", role: "assistant", text: "prepareId: prep-33" }],
      true,
      "zh",
    )
    expect(ctx.draftId).toBe("d-latest")
    expect(ctx.chapterName).toBe("第3章")
    expect(ctx.prepareId).toBe("prep-33")
    expect(ctx.mechanicalGateSummary).toContain("manual_review")
  })

  it("covers edge branches for pruning, draft sorting/empty state, long/empty prepareId extraction, unknown gate status, empty handoff context, and stop-reason badges", () => {
    const map = { "msg-w1": "ch01" }
    expect(pruneSavedDraftMapForTranscript(map, [{ id: "msg-other" }])).toBe(map)

    const emptyCtx = buildReviewerHandoffContextFromDrafts([], [], true, "zh")
    expect(emptyCtx).toEqual({
      draftId: null,
      chapterName: null,
      prepareId: null,
      mechanicalGateSummary: null,
      attachedLocalMcp: true,
    })

    const undatedDrafts = [
      { id: "d-a", chapterName: "第1章", content: "a", status: "draft" },
      { id: "d-b", chapterName: "第2章", content: "b", status: "draft" },
    ] as unknown as ChapterDraft[]
    const undatedCtx = buildReviewerHandoffContextFromDrafts(undatedDrafts, [], true, "en")
    expect(undatedCtx.draftId).toBe("d-a")

    expect(extractLatestPrepareId(null as unknown as AcpTranscriptItem[])).toBeNull()
    expect(
      extractLatestPrepareId([
        { id: "u1", role: "user", text: "prepareId: ignored-user" },
        { id: "a-empty", role: "assistant", text: "" },
        {
          id: "a-tool-empty",
          role: "assistant",
          text: "",
          tools: [{ id: "t1", title: undefined as unknown as string, status: "completed" }],
        },
      ]),
    ).toBeNull()
    const longText = `${"a".repeat(20_500)} prepareId: prep-tail-20k`
    expect(extractLatestPrepareId([{ id: "a-long", role: "assistant", text: longText }])).toBe("prep-tail-20k")

    const unknownStatusDraft = {
      adoptionGate: { status: "unexpected_status" as never },
      partial: false,
      revisionRound: 0,
    }
    expect(summarizeDraftGateStatus(unknownStatusDraft, "zh")).toContain("unassessed")
    expect(summarizeDraftGateStatus(unknownStatusDraft, "en")).toContain("unassessed")
    expect(
      summarizeDraftGateStatus(
        { adoptionGate: { status: "partial" as const }, partial: true, revisionRound: 0 },
        "zh",
      ),
    ).toBe("部分通过/截断稿 (partial)")

    const emptyZhPrompt = buildReviewerHandoffPrompt({}, "zh")
    expect(emptyZhPrompt).toContain("draft.list")
    expect(emptyZhPrompt).not.toContain("目标章节")
    const emptyEnPrompt = buildReviewerHandoffPrompt({}, "en")
    expect(emptyEnPrompt).toContain("draft.list")
    expect(emptyEnPrompt).not.toContain("Target chapter")

    const t = ((key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}:${String(opts.reason ?? "")}` : key) as unknown as Parameters<
      typeof resolveStopReasonBadge
    >[1]
    expect(resolveStopReasonBadge(null, t)).toEqual({ label: null, highlighted: false })
    expect(resolveStopReasonBadge("end_turn", t)).toEqual({
      label: "antigravityAcp.stopReason.end_turn",
      highlighted: false,
    })
    expect(resolveStopReasonBadge("max_tokens", t)).toEqual({
      label: "antigravityAcp.stopReason.max_tokens",
      highlighted: true,
    })
    expect(resolveStopReasonBadge("refusal", t)).toEqual({
      label: "antigravityAcp.stopReason.refusal",
      highlighted: true,
    })
    expect(resolveStopReasonBadge("cancelled", t)).toEqual({
      label: "antigravityAcp.stopReason.cancelled",
      highlighted: true,
    })
    expect(resolveStopReasonBadge("tool_limit", t)).toEqual({
      label: "antigravityAcp.stopReason.label:tool_limit",
      highlighted: false,
    })
  })

  it("embeds fallbackDraftText only when local MCP is detached and builds bidirectional Reviewer->Writer and Architect->Writer handoff prompts", () => {
    const drafts: ChapterDraft[] = [
      { id: "d-fallback", chapterName: "第6章 风雪夜", content: "林川推开柴门，风雪扑面而来。", createdAt: 500, status: "draft" },
    ]
    const ctxNoMcp = buildReviewerHandoffContextFromDrafts(drafts, [], false, "zh")
    expect(ctxNoMcp.fallbackDraftText).toContain("林川推开柴门")
    const promptNoMcp = buildReviewerHandoffPrompt(ctxNoMcp, "zh")
    expect(promptNoMcp).toContain("林川推开柴门")

    const ctxWithMcp = buildReviewerHandoffContextFromDrafts(drafts, [], true, "zh")
    expect(ctxWithMcp.fallbackDraftText).toBeUndefined()
    const promptWithMcp = buildReviewerHandoffPrompt(ctxWithMcp, "zh")
    expect(promptWithMcp).not.toContain("林川推开柴门")

    const summary = extractLatestAssistantSummary([
      { id: "u1", role: "user", text: "Please review" },
      { id: "a1", role: "assistant", text: "P0 问题：第 3 段剑穗颜色与第 2 章设定冲突。" },
    ])
    expect(summary).toContain("剑穗颜色")
    expect(extractLatestAssistantSummary([])).toBeNull()

    for (const lang of ["zh", "en"]) {
      const revToWriter = buildWriterRevisionHandoffPrompt(
        {
          draftId: "d-fallback",
          chapterName: "第6章 风雪夜",
          reviewerVerdict: summary,
          attachedLocalMcp: true,
        },
        lang,
      )
      expect(revToWriter).toContain("d-fallback")
      expect(revToWriter).toContain("draft.patch")
      expect(revToWriter).toContain("gate.check_mechanical")
      expect(revToWriter).not.toContain("draft.accept")

      const archToWriter = buildArchitectToWriterHandoffPrompt(
        {
          chapterNumber: 7,
          architectBrief: "第 7 章核心冲突：雨夜伏击与旧友背叛。",
          attachedLocalMcp: true,
        },
        lang,
      )
      expect(archToWriter).toContain("7")
      expect(archToWriter).toContain("context.prepare_write")
      expect(archToWriter).toContain("chapter.write")
      expect(archToWriter).not.toContain("draft.accept")
    }
  })

  it("P2: attachedLocalMcp=true（按引用模式）时 buildReviewerHandoffPrompt UTF-8 字节数恒 ≤ 4KB", () => {
    const encoder = new TextEncoder()
    expect(ACP_HANDOFF_ENVELOPE_MAX_BYTES).toBe(4096)
    for (const lang of ["zh", "en"]) {
      const prompt = buildReviewerHandoffPrompt(
        {
          draftId: "draft_20261218_ch12_abcd",
          chapterName: "第12章 暗渠回响与铜钥真相",
          prepareId: "prep_20261218_ch12_0001",
          mechanicalGateSummary: lang === "zh"
            ? "机械门控已通过 (passed)；第 1 轮修订"
            : "Mechanical gate passed (passed); revision round 1",
          attachedLocalMcp: true,
        },
        lang,
      )
      expect(encoder.encode(prompt).length).toBeLessThanOrEqual(ACP_HANDOFF_ENVELOPE_MAX_BYTES)
    }
  })

  it("buildReviewerComposerHandoffText routes between standard and cold blind-review package", () => {
    const ctx = {
      draftId: "draft-1",
      chapterName: "第1章 启程",
      attachedLocalMcp: true,
    }
    const standard = buildReviewerComposerHandoffText({
      ctx,
      lang: "zh",
      blindReviewMode: false,
      blindPackage: null,
    })
    expect(standard).toBe(buildReviewerHandoffPrompt(ctx, "zh"))

    const blind = buildReviewerComposerHandoffText({
      ctx,
      lang: "zh",
      blindReviewMode: true,
      blindPackage: {
        chapterName: "第1章 启程",
        draftId: "draft-1",
        pureDraftBody: "风吹过长街。",
        previousChapterTailAnchor: "",
        bookRulesSummary: "禁止现代梗",
        scoringRedlines: ["Consistency(P0) > Anti-AI(P1) > Quality(P2)"],
        strippedSignalsCount: 1,
      },
    })
    expect(blind).toContain("【冷盲审净化包 · 独立只读审校】")
    expect(blind).toContain("风吹过长街。")
  })
})
