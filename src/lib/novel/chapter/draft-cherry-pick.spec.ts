// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest"
import type { ChapterDraft } from "../lifecycle-types"
import {
  assembleCherryPickedDraft,
  buildDraftLineageTree,
  commitCherryPickAsPendingDraft,
  splitDraftIntoParagraphs,
} from "./draft-cherry-pick"

const SAMPLE_SNAPSHOT = "a".repeat(64)

function makeDraft(overrides: Partial<ChapterDraft> & { id: string; content: string }): ChapterDraft {
  return {
    chapterName: "第12章 暗潮",
    createdAt: 1_700_000_000_000,
    status: "draft",
    ...overrides,
  }
}

describe("draft-cherry-pick (#189.1)", () => {
  it("按 parentDraftId 构建稳定多代血缘树并保留 depth 与 orderedIds", () => {
    const d1 = makeDraft({ id: "draft_root", content: "第一段", createdAt: 100, revisionRound: 1 })
    const d2 = makeDraft({
      id: "draft_child_a",
      parentDraftId: "draft_root",
      content: "子稿A",
      createdAt: 200,
      revisionRound: 2,
    })
    const d3 = makeDraft({
      id: "draft_child_b",
      parentDraftId: "draft_root",
      content: "子稿B",
      createdAt: 300,
      revisionRound: 2,
    })
    const d4 = makeDraft({
      id: "draft_grandchild",
      parentDraftId: "draft_child_a",
      content: "孙稿",
      createdAt: 400,
      revisionRound: 3,
    })

    // 乱序传入应产出稳定有序血缘树
    const tree = buildDraftLineageTree([d4, d3, d1, d2])
    expect(tree.brokenCycleIds).toEqual([])
    expect(tree.orphanDraftIds).toEqual([])
    expect(tree.roots).toHaveLength(1)
    expect(tree.roots[0]?.draft.id).toBe("draft_root")
    expect(tree.roots[0]?.depth).toBe(0)
    expect(tree.roots[0]?.children.map((c) => c.draft.id)).toEqual(["draft_child_a", "draft_child_b"])
    expect(tree.roots[0]?.children[0]?.children[0]?.draft.id).toBe("draft_grandchild")
    expect(tree.roots[0]?.children[0]?.children[0]?.depth).toBe(2)
    expect(tree.orderedIds).toEqual(["draft_root", "draft_child_a", "draft_grandchild", "draft_child_b"])
  })

  it("环检测与缺失父节点保护：自环、多节点环与断链孤儿均安全构建且不死循环", () => {
    const selfLoop = makeDraft({
      id: "draft_self",
      parentDraftId: "draft_self",
      content: "自环稿",
      createdAt: 100,
    })
    const cycA = makeDraft({
      id: "draft_cyc_a",
      parentDraftId: "draft_cyc_b",
      content: "环A",
      createdAt: 200,
    })
    const cycB = makeDraft({
      id: "draft_cyc_b",
      parentDraftId: "draft_cyc_a",
      content: "环B",
      createdAt: 250,
    })
    const orphan = makeDraft({
      id: "draft_orphan",
      parentDraftId: "draft_deleted_parent",
      content: "孤儿稿",
      createdAt: 300,
    })

    const tree = buildDraftLineageTree([cycB, orphan, selfLoop, cycA])
    expect(tree.orderedIds).toHaveLength(4)
    expect(tree.brokenCycleIds).toEqual(expect.arrayContaining(["draft_self", "draft_cyc_a"]))
    expect(tree.orphanDraftIds).toEqual(["draft_orphan"])
    const selfNode = tree.roots.find((n) => n.draft.id === "draft_self")
    expect(selfNode?.cycleBroken).toBe(true)
    const cycRoot = tree.roots.find((n) => n.draft.id === "draft_cyc_a")
    expect(cycRoot?.cycleBroken).toBe(true)
    expect(cycRoot?.children.map((c) => c.draft.id)).toEqual(["draft_cyc_b"])
    const orphanNode = tree.roots.find((n) => n.draft.id === "draft_orphan")
    expect(orphanNode?.missingParentId).toBe("draft_deleted_parent")
  })

  it("段落拆分与跨稿任意顺序混拼（含缺失选段诊断）", () => {
    const d1 = makeDraft({
      id: "draft_v1",
      content: "雨夜长街无人。\n\n林越推开木门。\n\n屋内灯火微弱。",
    })
    const d2 = makeDraft({
      id: "draft_v2",
      content: "朔风卷着残雪掠过长街。\n\n沈清歌早已在案前等候。",
    })

    const segs = splitDraftIntoParagraphs(d1.content)
    expect(segs.map((s) => s.text)).toEqual(["雨夜长街无人。", "林越推开木门。", "屋内灯火微弱。"])

    const assembled = assembleCherryPickedDraft(
      [d1, d2],
      [
        { draftId: "draft_v2", paragraphIndex: 0 },
        { draftId: "draft_v1", paragraphIndex: 1 },
        { draftId: "draft_v2", paragraphIndex: 1 },
        { draftId: "draft_v1", paragraphIndex: 99 },
      ],
    )

    expect(assembled.content).toBe(
      "朔风卷着残雪掠过长街。\n\n林越推开木门。\n\n沈清歌早已在案前等候。",
    )
    expect(assembled.paragraphCount).toBe(3)
    expect(assembled.sourceDraftIds).toEqual(["draft_v2", "draft_v1"])
    expect(assembled.missingSelections).toEqual([{ draftId: "draft_v1", paragraphIndex: 99 }])
  })

  it("Draft-first 硬约束：提交仅调用 writeDraft 生成新的 pending（unassessed）修订草稿", async () => {
    const d1 = makeDraft({
      id: "draft_v1",
      content: "首段旧稿。\n\n次段旧稿。",
      revisionRound: 1,
      baseSnapshotId: SAMPLE_SNAPSHOT,
    })
    const d2 = makeDraft({
      id: "draft_v2",
      parentDraftId: "draft_v1",
      content: "首段新稿。\n\n次段新稿。",
      revisionRound: 2,
      baseSnapshotId: SAMPLE_SNAPSHOT,
    })

    const mockWriteDraft = vi.fn(async (_projectPath, chapterName, content, meta) => ({
      id: "draft_merged_001",
      chapterName,
      content,
      createdAt: 1_700_000_005_000,
      status: "draft" as const,
      sourceConversationId: meta?.sourceConversationId,
      parentDraftId: meta?.parentDraftId,
      revisionRound: meta?.revisionRound,
      baseSnapshotId: meta?.baseSnapshotId,
      adoptionGate: { status: "unassessed" as const },
    }))

    const result = await commitCherryPickAsPendingDraft(
      {
        projectPath: "/proj",
        chapterName: "第12章 暗潮",
        drafts: [d1, d2],
        selections: [
          { draftId: "draft_v1", paragraphIndex: 0 },
          { draftId: "draft_v2", paragraphIndex: 1 },
        ],
        primaryParentDraftId: "draft_v2",
      },
      { writeDraft: mockWriteDraft },
    )

    expect(mockWriteDraft).toHaveBeenCalledTimes(1)
    expect(mockWriteDraft).toHaveBeenCalledWith(
      "/proj",
      "第12章 暗潮",
      "首段旧稿。\n\n次段新稿。",
      {
        sourceConversationId: "user:draft-cherry-pick",
        adoptionGate: "unassessed",
        parentDraftId: "draft_v2",
        revisionRound: 3,
        baseSnapshotId: SAMPLE_SNAPSHOT,
      },
    )
    expect(result.draft.status).toBe("draft")
    expect(result.draft.adoptionGate?.status).toBe("unassessed")
    expect(result.parentDraftId).toBe("draft_v2")
    expect(result.revisionRound).toBe(3)

    await expect(
      commitCherryPickAsPendingDraft(
        {
          projectPath: "/proj",
          chapterName: "第12章 暗潮",
          drafts: [d1],
          selections: [],
        },
        { writeDraft: mockWriteDraft },
      ),
    ).rejects.toThrow("请至少勾选一个段落")
  })

  it("#208-4: 自动剥离 YAML Frontmatter、单换行中文网文不塌缩为 1 块，并在拼装与提交时保留主源 Frontmatter", async () => {
    const fmA = "---\ntitle: 第十二章 暗潮\nchapter_number: 12\nstatus: draft\n---\n\n"
    const fmB = "---\ntitle: 第十二章 暗潮（备选）\nchapter_number: 12\n---\n\n"
    const d1 = makeDraft({
      id: "draft_single_a",
      content: `${fmA}# 第十二章 暗潮\n\n夜雨拍打青石阶。\n林渊握紧长剑。\n檐下灯笼忽明忽暗。\n远处传来马蹄声。`,
      revisionRound: 1,
    })
    const d2 = makeDraft({
      id: "draft_single_b",
      parentDraftId: "draft_single_a",
      content: `\uFEFF${fmB}朔风卷过残檐。\n沈清歌冷眼望向长街。\n门闩轰然断裂。`,
      revisionRound: 2,
    })

    const segsA = splitDraftIntoParagraphs(d1.content)
    expect(segsA.map((s) => s.text)).toEqual([
      "# 第十二章 暗潮",
      "夜雨拍打青石阶。",
      "林渊握紧长剑。",
      "檐下灯笼忽明忽暗。",
      "远处传来马蹄声。",
    ])
    expect(segsA.every((s) => !s.text.includes("chapter_number"))).toBe(true)

    const segsB = splitDraftIntoParagraphs(d2.content)
    expect(segsB.map((s) => s.text)).toEqual([
      "朔风卷过残檐。",
      "沈清歌冷眼望向长街。",
      "门闩轰然断裂。",
    ])

    const assembled = assembleCherryPickedDraft(
      [d1, d2],
      [
        { draftId: "draft_single_a", paragraphIndex: 1 },
        { draftId: "draft_single_b", paragraphIndex: 2 },
      ],
      "draft_single_a",
    )
    expect(assembled.content).toBe(`${fmA}夜雨拍打青石阶。\n\n门闩轰然断裂。`)
    expect(assembled.paragraphCount).toBe(2)
    expect(assembled.totalChars).toBe("夜雨拍打青石阶。".length + "门闩轰然断裂。".length)

    const mockWriteDraft = vi.fn(async (_pp, chapterName, content, meta) => ({
      id: "draft_single_merged",
      chapterName,
      content,
      createdAt: 1_700_000_010_000,
      status: "draft" as const,
      parentDraftId: meta?.parentDraftId,
      revisionRound: meta?.revisionRound,
      adoptionGate: { status: "unassessed" as const },
    }))
    await commitCherryPickAsPendingDraft(
      {
        projectPath: "/proj",
        chapterName: "第12章 暗潮",
        drafts: [d1, d2],
        selections: [
          { draftId: "draft_single_a", paragraphIndex: 1 },
          { draftId: "draft_single_b", paragraphIndex: 2 },
        ],
        primaryParentDraftId: "draft_single_b",
      },
      { writeDraft: mockWriteDraft },
    )
    expect(mockWriteDraft.mock.calls[0]?.[2]).toBe(`${fmB}夜雨拍打青石阶。\n\n门闩轰然断裂。`)
  })
})
