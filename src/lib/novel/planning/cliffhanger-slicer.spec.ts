// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest"
import type { ChapterDraft } from "../lifecycle-types"
import {
  executeChapterSliceToDrafts,
  planChapterSliceDrafts,
  suggestCliffhangerCuts,
  undoChapterSliceDrafts,
} from "./cliffhanger-slicer"

function padParagraph(prefix: string, targetChars: number): string {
  const unit = "林渊沿着青石长廊缓步前行，雨声敲打着檐角铜铃，远处灯火明灭不定。"
  let out = prefix
  while (out.replace(/\s+/g, "").length < targetChars) {
    out += unit
  }
  return out
}

function buildTwoChapterSample(): string {
  // 走廊设为 min=400, target=600, max=850；总字数约 1260 字
  // 段落 0 (220字): 铺垫
  // 段落 1 (240字): 平坡泄气收尾（累计 ~460，落在走廊内但带 flat_resolution 红牌）
  // 段落 2 (150字): 高期待感复合刀口（累计 ~610，落在走廊内且命中危机+反转+追问）
  // 段落 3 (240字): 下半承接
  // 段落 4 (210字): 冲突展开
  // 段落 5 (200字): 收尾
  return [
    padParagraph("夜雨倾盆，长街空无一人，林渊推开暗阁偏门走入庭院。", 220),
    `${padParagraph("两人核对完账册后各自散去，他长舒一口气，洗漱完毕倒头便睡，一夜无话。", 210)}众人各自回房，归于平静，一切如常。`,
    "门外脚步声骤然逼近，房门轰然被踹开，寒光一闪剑锋已至喉间！林渊抬头看清来人腰间令牌，瞳孔骤缩——幕后主谋竟然是早已死去三年的师兄！“你究竟是谁？当年灭门真相到底——”",
    padParagraph("林渊侧身避开剑锋，反手扣住来人手腕，冷雨顺着檐角砸在青砖上。", 240),
    padParagraph("黑衣人冷笑一声，袖中甩出半块染血玉佩，落在石阶上发出清脆声响。", 210),
    padParagraph("远处钟楼响起三更鼓声，暗巷尽头已有火把连成一线迅速合围过来。", 200),
  ].join("\n\n")
}

describe("cliffhanger-slicer (#129.2 & #129.3)", () => {
  it("空文本或单段文本安全返回空方案与提示", () => {
    const empty = suggestCliffhangerCuts({ sourceText: "   \n  " })
    expect(empty.totalChars).toBe(0)
    expect(empty.plans).toEqual([])
    expect(empty.notes.length).toBeGreaterThan(0)

    const single = suggestCliffhangerCuts({ sourceText: "只有一段正文内容。" })
    expect(single.plans).toEqual([])
    expect(single.paragraphCount).toBe(1)
  })

  it("4 类上升沿信号识别并加分，平坡红牌显著扣分，Top-1 确定性避开平坡选择高期待感刀口", () => {
    const sample = buildTwoChapterSample()
    const report = suggestCliffhangerCuts({
      sourceText: sample,
      minChars: 400,
      targetChars: 600,
      maxChars: 850,
      topK: 3,
    })

    expect(report.plans.length).toBeGreaterThanOrEqual(2)
    const top1 = report.plans[0]!
    expect(top1.rank).toBe(1)
    expect(top1.allWithinCorridor).toBe(true)
    // 段落索引 2 为高期待感复合刀口，必须击败段落索引 1 的平坡泄气段
    expect(top1.cutParagraphIndices).toEqual([2])
    expect(top1.redFlagCount).toBe(0)

    const cliffCut = report.candidates.find((c) => c.paragraphIndex === 2)!
    const signalKinds = cliffCut.signals.map((s) => s.kind)
    expect(signalKinds).toContain("crisis_escalation")
    expect(signalKinds).toContain("revelation_twist")
    expect(signalKinds).toContain("urgent_question_or_cut")
    expect(signalKinds).toContain("countdown_and_stakes")

    const flatCut = report.candidates.find((c) => c.paragraphIndex === 1)!
    expect(flatCut.redFlags.some((f) => f.code === "flat_resolution")).toBe(true)
    expect(cliffCut.score).toBeGreaterThan(flatCut.score + 35)
  })

  it("识别对话/引语硬劈与旁白总结平坡红牌", () => {
    const text = [
      `${padParagraph("林渊站在殿中，盯着案头密卷沉默良久。", 390)}他抬起眼，冷声道：`,
      "“这封密信绝不能落入外人之手。”他将信纸收入袖中。",
      `${padParagraph("他低声呢喃了一句：“这事千万不能让外人知晓", 390)}`,
      padParagraph("总而言之，时间一天天过去，接下来的日子平淡地度过，正如前文所述再无波折。", 420),
      padParagraph("半月后，驿站送来一封加急战书，只剩最后三日之内必须启程。", 420),
    ].join("\n\n")

    const report = suggestCliffhangerCuts({
      sourceText: text,
      minChars: 350,
      targetChars: 450,
      maxChars: 700,
    })

    const colonSplitCand = report.candidates.find((c) => c.paragraphIndex === 0)!
    expect(colonSplitCand.redFlags.some((f) => f.code === "mid_dialogue_split")).toBe(true)

    const unclosedQuoteCand = report.candidates.find((c) => c.paragraphIndex === 2)!
    expect(unclosedQuoteCand.redFlags.some((f) => f.code === "mid_dialogue_split")).toBe(true)

    const expositionCand = report.candidates.find((c) => c.paragraphIndex === 3)!
    expect(expositionCand.redFlags.some((f) => f.code === "exposition_summary_slope")).toBe(true)
  })

  it("长文本 Top-K 排序完全确定性且执行耗时 < 120ms", () => {
    const paragraphs: string[] = []
    for (let i = 0; i < 36; i += 1) {
      if (i % 9 === 8) {
        paragraphs.push(
          `${padParagraph(`第${i + 1}段冲突升级，黑影破门而入，寒光一闪剑锋已至！`, 260)}他瞳孔骤缩：“幕后主谋竟然是你？只剩最后三息——”`,
        )
      } else if (i % 9 === 7) {
        paragraphs.push(`${padParagraph(`第${i + 1}段众人各自散去，松了一口气，一夜无话。`, 260)}一切如常。`)
      } else {
        paragraphs.push(padParagraph(`第${i + 1}段主线推进，角色在长廊交换情报。`, 300))
      }
    }
    const longText = paragraphs.join("\n\n")

    const first = suggestCliffhangerCuts({
      sourceText: longText,
      minChars: 2200,
      targetChars: 3000,
      maxChars: 4200,
      topK: 3,
    })
    const second = suggestCliffhangerCuts({
      sourceText: longText,
      minChars: 2200,
      targetChars: 3000,
      maxChars: 4200,
      topK: 3,
    })

    expect(first.totalChars).toBeGreaterThan(10_000)
    expect(first.plans.length).toBeGreaterThanOrEqual(2)
    expect(first.elapsedMs).toBeLessThan(120)
    expect(first.plans.map((p) => ({ id: p.planId, score: p.score, cuts: p.cutParagraphIndices }))).toEqual(
      second.plans.map((p) => ({ id: p.planId, score: p.score, cuts: p.cutParagraphIndices })),
    )
    expect(first.plans[0]!.score).toBeGreaterThanOrEqual(first.plans[1]!.score)
  })

  it("planChapterSliceDrafts 正确生成连续章名、字数与越界告警（零写盘）", () => {
    const sample = buildTwoChapterSample()
    const plan = planChapterSliceDrafts({
      sourceText: sample,
      cutParagraphIndices: [2],
      startChapterNumber: 12,
      chapterTitles: ["暗夜惊变", "血玉线索"],
      minChars: 400,
      targetChars: 600,
      maxChars: 850,
    })

    expect(plan.dryRun).toBe(true)
    expect(plan.sliceCount).toBe(2)
    expect(plan.startChapterNumber).toBe(12)
    expect(plan.endChapterNumber).toBe(13)
    expect(plan.slices[0]!.chapterName).toBe("第12章 暗夜惊变")
    expect(plan.slices[1]!.chapterName).toBe("第13章 血玉线索")
    expect(plan.slices[0]!.withinCorridor).toBe(true)
    expect(plan.slices[1]!.withinCorridor).toBe(true)
    expect(plan.slices[0]!.cutAfter?.paragraphIndex).toBe(2)
    expect(plan.slices[1]!.cutAfter).toBeNull()
  })

  it("executeChapterSliceToDrafts 默认 dryRun 零落盘；dryRun=false 未确认 fail-closed 拒写", async () => {
    const sample = buildTwoChapterSample()
    const writeDraftMock = vi.fn()
    const discardMock = vi.fn()

    const preview = await executeChapterSliceToDrafts(
      {
        projectPath: "/mock/book",
        sourceText: sample,
        cutParagraphIndices: [2],
        startChapterNumber: 5,
        minChars: 400,
        targetChars: 600,
        maxChars: 850,
      },
      { writeDraft: writeDraftMock, discardChapterDraft: discardMock },
    )

    expect(preview.dryRun).toBe(true)
    expect(preview.written).toBe(false)
    expect(preview.createdDraftIds).toEqual([])
    expect(writeDraftMock).not.toHaveBeenCalled()

    await expect(
      executeChapterSliceToDrafts(
        {
          projectPath: "/mock/book",
          sourceText: sample,
          cutParagraphIndices: [2],
          startChapterNumber: 5,
          dryRun: false,
          confirmed: false,
          minChars: 400,
          targetChars: 600,
          maxChars: 850,
        },
        { writeDraft: writeDraftMock, discardChapterDraft: discardMock },
      ),
    ).rejects.toThrow("SLICE_CONFIRMATION_REQUIRED")
    expect(writeDraftMock).not.toHaveBeenCalled()
  })

  it("确认后仅经 writeDraft 写入连续 pending 草稿并记录血缘，支持单步撤销归档", async () => {
    const sample = buildTwoChapterSample()
    let seq = 0
    const writeDraftMock = vi.fn(
      async (_projectPath: string, chapterName: string, content: string, meta?: Record<string, unknown>): Promise<ChapterDraft> => {
        seq += 1
        return {
          id: `draft_slice_${seq}`,
          chapterName,
          content,
          createdAt: 1_760_000_000_000 + seq,
          status: "draft",
          sourceConversationId: String(meta?.sourceConversationId ?? ""),
          sourceMessageId: String(meta?.sourceMessageId ?? ""),
          parentDraftId: typeof meta?.parentDraftId === "string" ? meta.parentDraftId : undefined,
          adoptionGate: { status: "unassessed" },
        }
      },
    )
    const discardMock = vi.fn(async () => {})

    const res = await executeChapterSliceToDrafts(
      {
        projectPath: "/mock/book/",
        sourceText: sample,
        cutParagraphIndices: [2],
        startChapterNumber: 10,
        parentDraftId: "draft_parent_01",
        sourceLabel: "unit-ch10-11",
        dryRun: false,
        confirmed: true,
        minChars: 400,
        targetChars: 600,
        maxChars: 850,
      },
      { writeDraft: writeDraftMock, discardChapterDraft: discardMock, nowMs: () => 1_760_000_000_000 },
    )

    expect(res.dryRun).toBe(false)
    expect(res.written).toBe(true)
    expect(res.createdDraftIds).toEqual(["draft_slice_1", "draft_slice_2"])
    expect(res.createdDrafts.map((d) => d.chapterName)).toEqual(["第10章", "第11章"])
    expect(res.createdDrafts.every((d) => d.status === "draft" && d.adoptionGateStatus === "unassessed")).toBe(true)
    expect(res.lineage?.sourceSha256).toMatch(/^[a-f0-9]{64}$/)
    expect(res.lineage?.parentDraftId).toBe("draft_parent_01")
    expect(writeDraftMock).toHaveBeenCalledTimes(2)
    expect(writeDraftMock.mock.calls[0]?.[3]).toMatchObject({
      adoptionGate: "unassessed",
      parentDraftId: "draft_parent_01",
    })

    const undoRes = await undoChapterSliceDrafts(
      {
        projectPath: "/mock/book",
        draftIds: res.createdDraftIds,
        sliceBatchId: res.sliceBatchId ?? undefined,
      },
      { discardChapterDraft: discardMock },
    )

    expect(undoRes.allArchived).toBe(true)
    expect(undoRes.archivedDraftIds).toEqual(["draft_slice_1", "draft_slice_2"])
    expect(undoRes.failedDrafts).toEqual([])
    expect(discardMock).toHaveBeenCalledTimes(2)
    expect(discardMock).toHaveBeenNthCalledWith(1, "/mock/book", "draft_slice_1")
    expect(discardMock).toHaveBeenNthCalledWith(2, "/mock/book", "draft_slice_2")
  })

  it("中途 writeDraft 抛错时自动补偿标废已生成的草稿；部分撤销失败时如实汇报", async () => {
    const sample = buildTwoChapterSample()
    const writeDraftMock = vi
      .fn()
      .mockResolvedValueOnce({
        id: "draft_partial_1",
        chapterName: "第1章",
        content: "a",
        createdAt: 1,
        status: "draft",
        adoptionGate: { status: "unassessed" },
      } satisfies ChapterDraft)
      .mockRejectedValueOnce(new Error("disk full"))
    const discardMock = vi.fn(async () => {})

    await expect(
      executeChapterSliceToDrafts(
        {
          projectPath: "/mock/book",
          sourceText: sample,
          cutParagraphIndices: [2],
          startChapterNumber: 1,
          dryRun: false,
          confirmed: true,
          minChars: 400,
          targetChars: 600,
          maxChars: 850,
        },
        { writeDraft: writeDraftMock, discardChapterDraft: discardMock },
      ),
    ).rejects.toThrow("SLICE_WRITE_FAILED")

    expect(discardMock).toHaveBeenCalledTimes(1)
    expect(discardMock).toHaveBeenCalledWith("/mock/book", "draft_partial_1")

    const partialUndoDiscard = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("already saved"))
    const undoReport = await undoChapterSliceDrafts(
      { projectPath: "/mock/book", draftIds: ["draft_a", "draft_b"] },
      { discardChapterDraft: partialUndoDiscard },
    )
    expect(undoReport.allArchived).toBe(false)
    expect(undoReport.archivedDraftIds).toEqual(["draft_a"])
    expect(undoReport.failedDrafts).toEqual([{ draftId: "draft_b", error: "already saved" }])
  })

  it("#208-4: 防御性剥离 YAML Frontmatter，且推荐器与 Dry-Run 含场景分隔线时字数口径完全一致", () => {
    const fmBlock = [
      "\uFEFF---",
      "title: 第一章 暗夜",
      "chapter_number: 1",
      "status: draft",
      "---",
    ].join("\n")
    const withFmAndDividers = [
      fmBlock,
      padParagraph("林渊踏入雨巷，石阶湿滑。", 260),
      "### 场景一：暗阁密会",
      "---",
      `${padParagraph("门外脚步声骤然逼近，寒光一闪剑锋已至喉间！", 260)}“你究竟是谁？”`,
      "***",
      padParagraph("林渊反手格挡，袖中玉佩骤然裂开一道细纹。", 280),
      padParagraph("远处钟楼三更鼓响，黑影没入雨幕之中。", 260),
    ].join("\n\n")

    const suggestion = suggestCliffhangerCuts({
      sourceText: withFmAndDividers,
      minChars: 400,
      targetChars: 550,
      maxChars: 800,
      topK: 3,
    })
    expect(suggestion.plans.length).toBeGreaterThan(0)
    const best = suggestion.plans[0]!

    const dryRun = planChapterSliceDrafts({
      sourceText: withFmAndDividers,
      cutParagraphIndices: best.cutParagraphIndices,
      minChars: 400,
      targetChars: 550,
      maxChars: 800,
    })

    expect(dryRun.slices[0]!.content).not.toContain("chapter_number:")
    expect(dryRun.slices[0]!.content).not.toContain("status: draft")
    expect(dryRun.totalChars).toBe(suggestion.totalChars)
    expect(dryRun.slices.map((s) => s.charCount)).toEqual(best.sliceCharCounts)
  })

  it("#208-4: Beam Search 末步纳入末章走廊契合度与越界惩罚，优先选出全走廊方案", () => {
    // 构造 30 个等长 60 字高分段落（总计 1800 字），走廊 [540, 660] 切 3 章：
    // 末步纳入末章走廊契合度与越界惩罚后必须选出首中末三章均落走廊内的方案。
    const makeExact60 = (idx: number) =>
      `第${String(idx + 1).padStart(2, "0")}段黑影逼近门外寒光一闪剑锋已至喉间幕后真相竟然是师兄！你究竟是谁？`.padEnd(60, "夜")
    const paras = Array.from({ length: 30 }, (_, i) => makeExact60(i))
    const report = suggestCliffhangerCuts({
      sourceText: paras.join("\n\n"),
      minChars: 540,
      targetChars: 600,
      maxChars: 660,
      expectedChapterCount: 3,
      topK: 3,
    })
    expect(report.plans.length).toBeGreaterThan(0)
    expect(report.plans[0]!.allWithinCorridor).toBe(true)
    for (const count of report.plans[0]!.sliceCharCounts) {
      expect(count).toBeGreaterThanOrEqual(540)
      expect(count).toBeLessThanOrEqual(660)
    }
  })
})
