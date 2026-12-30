// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT
// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ChapterDraft } from "@/lib/novel/control-plane"
import { DraftCherryPickDialog } from "./draft-cherry-pick-dialog"

afterEach(() => cleanup())

const SAMPLE_DRAFTS: ChapterDraft[] = [
  {
    id: "draft_root_1",
    chapterName: "第18章 夜雨",
    content: "长街落满积水。\n\n林越停步回望。",
    createdAt: 1000,
    status: "draft",
    revisionRound: 1,
  },
  {
    id: "draft_rev_2",
    chapterName: "第18章 夜雨",
    parentDraftId: "draft_root_1",
    content: "暴雨敲打青石长街。\n\n沈清歌撑伞立在檐下。",
    createdAt: 2000,
    status: "draft",
    revisionRound: 2,
  },
]

describe("DraftCherryPickDialog (#189.1)", () => {
  it("展示血缘树、支持跨稿段落勾选与排序预览，提交仅调用 writeDraft 生成 pending 草稿", async () => {
    const onOpenChange = vi.fn()
    const onDraftCreated = vi.fn()
    const mockWriteDraft = vi.fn(async (_projectPath, chapterName, content, meta) => ({
      id: "draft_cherry_3",
      chapterName,
      content,
      createdAt: 3000,
      status: "draft" as const,
      parentDraftId: meta?.parentDraftId,
      revisionRound: meta?.revisionRound,
      adoptionGate: { status: "unassessed" as const },
    }))

    render(
      <DraftCherryPickDialog
        open
        onOpenChange={onOpenChange}
        projectPath="/novel-proj"
        chapterName="第18章 夜雨"
        drafts={SAMPLE_DRAFTS}
        commitDeps={{ writeDraft: mockWriteDraft }}
        onDraftCreated={onDraftCreated}
      />,
    )

    expect(screen.getByTestId("draft-cherry-pick-dialog")).toBeTruthy()
    expect(screen.getByTestId("cherry-pick-tree-node-draft_root_1").getAttribute("data-depth")).toBe("0")
    expect(screen.getByTestId("cherry-pick-tree-node-draft_rev_2").getAttribute("data-depth")).toBe("1")
    expect(screen.getByTestId("cherry-pick-compare-btn-draft_root_1").textContent).toContain("第18章 夜雨")
    expect(screen.getByTestId("cherry-pick-compare-btn-draft_rev_2").textContent).toContain("第18章 夜雨")

    const submitBtn = screen.getByTestId("cherry-pick-submit-btn") as HTMLButtonElement
    expect(submitBtn.disabled).toBe(true)

    // 从根稿勾选第 2 段、从修订稿勾选第 1 段，再调整顺序
    fireEvent.click(screen.getByTestId("cherry-pick-toggle-draft_root_1-1"))
    fireEvent.click(screen.getByTestId("cherry-pick-toggle-draft_rev_2-0"))
    expect(screen.getByTestId("cherry-pick-preview-text").textContent).toBe(
      "林越停步回望。\n\n暴雨敲打青石长街。",
    )

    // 将第 2 条上移至首位
    fireEvent.click(screen.getByTestId("cherry-pick-move-up-1"))
    expect(screen.getByTestId("cherry-pick-preview-text").textContent).toBe(
      "暴雨敲打青石长街。\n\n林越停步回望。",
    )

    expect(submitBtn.disabled).toBe(false)
    fireEvent.click(submitBtn)

    await waitFor(() => {
      expect(mockWriteDraft).toHaveBeenCalledTimes(1)
    })

    expect(mockWriteDraft).toHaveBeenCalledWith(
      "/novel-proj",
      "第18章 夜雨",
      "暴雨敲打青石长街。\n\n林越停步回望。",
      {
        sourceConversationId: "user:draft-cherry-pick",
        adoptionGate: "unassessed",
        parentDraftId: "draft_rev_2",
        revisionRound: 3,
      },
    )
    expect(onDraftCreated).toHaveBeenCalledTimes(1)
    expect(onDraftCreated.mock.calls[0]?.[0]?.draft?.status).toBe("draft")
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("writeDraft 抛错时展示可读错误提示并保持弹窗开启", async () => {
    const onOpenChange = vi.fn()
    const failingWriteDraft = vi.fn(async () => {
      throw new Error("模拟磁盘写入失败")
    })

    render(
      <DraftCherryPickDialog
        open
        onOpenChange={onOpenChange}
        projectPath="/novel-proj"
        chapterName="第18章 夜雨"
        drafts={SAMPLE_DRAFTS}
        commitDeps={{ writeDraft: failingWriteDraft }}
      />,
    )

    fireEvent.click(screen.getByTestId("cherry-pick-toggle-draft_root_1-0"))
    fireEvent.click(screen.getByTestId("cherry-pick-submit-btn"))

    const alert = await screen.findByTestId("cherry-pick-error")
    expect(alert.textContent).toContain("模拟磁盘写入失败")
    expect(onOpenChange).not.toHaveBeenCalledWith(false)
  })
})
