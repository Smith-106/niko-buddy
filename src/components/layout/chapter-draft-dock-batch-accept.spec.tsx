// @vitest-environment jsdom
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import "@testing-library/jest-dom/vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ChapterDraft } from "@/lib/novel/control-plane"
import { ChapterDraftDockBatchAccept } from "./chapter-draft-dock-batch-accept"

const recordGuardMock = vi.fn()
vi.mock("@/commands/mcp-server", () => ({
  recordFormalCommitGuard: (...args: unknown[]) => recordGuardMock(...args),
}))

const listStagedMock = vi.fn()
const removeStagedMock = vi.fn().mockResolvedValue(undefined)
vi.mock("@/lib/mcp/snapshot-staging-tool", () => ({
  listStagedSnapshots: (...args: unknown[]) => listStagedMock(...args),
  removeStagedSnapshot: (...args: unknown[]) => removeStagedMock(...args),
}))

const prepareSnapshotMock = vi.fn()
const commitSnapshotMock = vi.fn()
vi.mock("@/lib/novel/memory", () => ({
  prepareInteractiveChapterSnapshot: (...args: unknown[]) => prepareSnapshotMock(...args),
  commitInteractiveChapterSnapshot: (...args: unknown[]) => commitSnapshotMock(...args),
}))

vi.mock("@/lib/novel/chapter", async () => {
  const actual = await vi.importActual<typeof import("@/lib/novel/chapter")>("@/lib/novel/chapter")
  return {
    ...actual,
    resolveChapterDraftAdoptionTarget: vi.fn(
      async (_pp: string, draft: ChapterDraft) => `/book/demo/wiki/chapters/${draft.id}.md`,
    ),
    acceptChapterDraftWithLifecycle: vi.fn(async (input: { formalChapterPath: string }) => ({
      formalChapterPath: input.formalChapterPath,
    })),
  }
})

vi.mock("@/stores/wiki-store", () => ({
  useWikiStore: (selector: (s: unknown) => unknown) =>
    selector({ novelMode: true, bumpDataVersion: vi.fn() }),
}))

describe("ChapterDraftDockBatchAccept", () => {
  afterEach(() => cleanup())

  beforeEach(() => {
    recordGuardMock.mockReset().mockResolvedValue({
      fileSnapshotId: "fs-1",
      timelineSnapshotId: "ts-1",
      copiedStateFiles: [],
      auditRecorded: true,
    })
    listStagedMock.mockReset().mockResolvedValue([])
    removeStagedMock.mockReset().mockResolvedValue(undefined)
    prepareSnapshotMock.mockReset().mockResolvedValue({ ok: false, error: "bad json" })
    commitSnapshotMock.mockReset().mockResolvedValue(undefined)
  })

  it("opens 2-step alertdialog confirm and executes ready drafts sequentially by chapter number", async () => {
    const onDone = vi.fn()
    const onAdopted = vi.fn()
    const drafts: ChapterDraft[] = [
      {
        id: "ch2",
        chapterName: "第2章",
        content: "二",
        status: "draft",
        createdAt: 200,
        adoptionGate: { status: "passed", updatedAt: 200, summary: "ok" } as never,
      } as ChapterDraft,
      {
        id: "ch1",
        chapterName: "第1章",
        content: "一",
        status: "draft",
        createdAt: 100,
        adoptionGate: { status: "passed", updatedAt: 100, summary: "ok" } as never,
      } as ChapterDraft,
    ]

    render(
      <ChapterDraftDockBatchAccept
        projectPath="/book/demo"
        drafts={drafts}
        onDone={onDone}
        onAdopted={onAdopted}
      />,
    )

    fireEvent.click(screen.getByTestId("chapter-draft-batch-accept-btn"))
    expect(screen.getByTestId("chapter-draft-batch-accept-confirm")).toHaveAttribute("role", "alertdialog")
    fireEvent.click(screen.getByTestId("chapter-draft-batch-accept-confirm-yes"))

    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1))
    expect(recordGuardMock).toHaveBeenCalledTimes(2)
    expect(recordGuardMock.mock.calls[0]?.[0]?.chapterNumber).toBe(1)
    expect(recordGuardMock.mock.calls[1]?.[0]?.chapterNumber).toBe(2)
    expect(onDone).toHaveBeenCalledWith("success", expect.stringContaining("2/2"), true)
    expect(onAdopted).toHaveBeenCalledTimes(2)
  })

  it("returns null with no ready drafts, supports Escape cancel, adoptAndIngest, and error states", async () => {
    const onDone = vi.fn()
    const { container, rerender } = render(
      <ChapterDraftDockBatchAccept projectPath="/book/demo" drafts={[]} onDone={onDone} />,
    )
    expect(container.firstChild).toBeNull()

    const singleDraft: ChapterDraft[] = [
      {
        id: "ch1",
        chapterName: "第1章",
        content: "一",
        status: "draft",
        createdAt: 100,
        adoptionGate: { status: "passed", updatedAt: 100, summary: "ok" } as never,
      } as ChapterDraft,
    ]
    const adoptAndIngest = vi.fn().mockResolvedValue(undefined)
    rerender(
      <ChapterDraftDockBatchAccept
        projectPath="/book/demo"
        drafts={singleDraft}
        adoptAndIngest={adoptAndIngest}
        onDone={onDone}
      />,
    )

    fireEvent.click(screen.getByTestId("chapter-draft-batch-accept-btn"))
    fireEvent.keyDown(window, { key: "Enter" })
    expect(screen.getByTestId("chapter-draft-batch-accept-confirm")).toBeInTheDocument()
    fireEvent.keyDown(window, { key: "Escape" })
    expect(screen.queryByTestId("chapter-draft-batch-accept-confirm")).not.toBeInTheDocument()

    // 点击确认走 adoptAndIngest 路径
    fireEvent.click(screen.getByTestId("chapter-draft-batch-accept-btn"))
    fireEvent.click(screen.getByTestId("chapter-draft-batch-accept-confirm-yes"))
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1))
    expect(adoptAndIngest).toHaveBeenCalledTimes(1)

    // 守卫抛错返回 error tone
    onDone.mockClear()
    recordGuardMock.mockRejectedValueOnce(new Error("guard boom"))
    fireEvent.click(screen.getByTestId("chapter-draft-batch-accept-btn"))
    fireEvent.click(screen.getByTestId("chapter-draft-batch-accept-confirm-yes"))
    await waitFor(() => expect(onDone).toHaveBeenCalledWith("error", expect.stringContaining("0/1"), false))

    // 存在暂存快照且 prepare 失败/抛错仍安全完成
    onDone.mockClear()
    listStagedMock.mockResolvedValueOnce([{ chapterNumber: 1, rawSnapshotJson: "{invalid" }])
    fireEvent.click(screen.getByTestId("chapter-draft-batch-accept-btn"))
    fireEvent.click(screen.getByTestId("chapter-draft-batch-accept-confirm-yes"))
    await waitFor(() => expect(onDone).toHaveBeenCalledWith("success", expect.stringContaining("1/1"), true))

    // 点击取消按钮关闭弹窗
    fireEvent.click(screen.getByTestId("chapter-draft-batch-accept-btn"))
    fireEvent.click(screen.getByTestId("chapter-draft-batch-accept-confirm-cancel"))
    expect(screen.queryByTestId("chapter-draft-batch-accept-confirm")).not.toBeInTheDocument()

    // 匹配暂存快照且 prepare 成功时提交记忆并清理暂存
    onDone.mockClear()
    listStagedMock.mockResolvedValueOnce([{ chapterNumber: 1, rawSnapshotJson: '{"s":1}' }])
    prepareSnapshotMock.mockResolvedValueOnce({ ok: true, prepared: { ch: 1 } })
    fireEvent.click(screen.getByTestId("chapter-draft-batch-accept-btn"))
    fireEvent.click(screen.getByTestId("chapter-draft-batch-accept-confirm-yes"))
    await waitFor(() => expect(onDone).toHaveBeenCalledWith("success", expect.stringContaining("1/1"), true))
    expect(commitSnapshotMock).toHaveBeenCalledTimes(1)
    expect(removeStagedMock).toHaveBeenCalledWith("/book/demo", 1)

    // 2 篇草稿中第 1 篇成功、第 2 篇守卫失败时返回 warning tone
    onDone.mockClear()
    recordGuardMock
      .mockResolvedValueOnce({
        fileSnapshotId: "fs-1",
        timelineSnapshotId: "ts-1",
        copiedStateFiles: [],
        auditRecorded: true,
      })
      .mockRejectedValueOnce(new Error("ch2 guard fail"))
    const twoDrafts: ChapterDraft[] = [
      ...singleDraft,
      {
        id: "ch2",
        chapterName: "第2章",
        content: "二",
        status: "draft",
        createdAt: 200,
        adoptionGate: { status: "passed", updatedAt: 200, summary: "ok" } as never,
      } as ChapterDraft,
    ]
    rerender(
      <ChapterDraftDockBatchAccept
        projectPath="/book/demo"
        drafts={twoDrafts}
        onDone={onDone}
      />,
    )
    fireEvent.click(screen.getByTestId("chapter-draft-batch-accept-btn"))
    fireEvent.click(screen.getByTestId("chapter-draft-batch-accept-confirm-yes"))
    await waitFor(() => expect(onDone).toHaveBeenCalledWith("warning", expect.stringContaining("1/2"), true))

    // 无章号草稿与无项目前缀路径回退
    onDone.mockClear()
    const { resolveChapterDraftAdoptionTarget } = await import("@/lib/novel/chapter")
    vi.mocked(resolveChapterDraftAdoptionTarget).mockResolvedValueOnce("/other-root/extra.md")
    const noNumDrafts: ChapterDraft[] = [
      {
        id: "extra",
        chapterName: "番外",
        content: "外",
        status: "draft",
        createdAt: 100,
        adoptionGate: { status: "passed", updatedAt: 100, summary: "ok" } as never,
      } as ChapterDraft,
    ]
    rerender(
      <ChapterDraftDockBatchAccept
        projectPath="/book/demo"
        drafts={noNumDrafts}
        onDone={onDone}
      />,
    )
    fireEvent.click(screen.getByTestId("chapter-draft-batch-accept-btn"))
    fireEvent.click(screen.getByTestId("chapter-draft-batch-accept-confirm-yes"))
    await waitFor(() => expect(onDone).toHaveBeenCalledWith("success", expect.stringContaining("1/1"), true))
    const lastGuardCall = recordGuardMock.mock.calls[recordGuardMock.mock.calls.length - 1]
    expect(lastGuardCall?.[0]?.targetRelPath).toBe("/other-root/extra.md")
    expect(lastGuardCall?.[0]?.chapterNumber).toBe(0)

    // 暂存快照 commit 抛错时安全捕获 warn 且主流程仍成功；无章号草稿走 adoptAndIngest 不传 chapterNumber
    onDone.mockClear()
    listStagedMock.mockResolvedValueOnce([{ chapterNumber: 1, rawSnapshotJson: '{"s":1}' }])
    prepareSnapshotMock.mockResolvedValueOnce({ ok: true, prepared: { ch: 1 } })
    commitSnapshotMock.mockRejectedValueOnce(new Error("commit boom"))
    rerender(
      <ChapterDraftDockBatchAccept
        projectPath="/book/demo"
        drafts={singleDraft}
        onDone={onDone}
      />,
    )
    fireEvent.click(screen.getByTestId("chapter-draft-batch-accept-btn"))
    fireEvent.click(screen.getByTestId("chapter-draft-batch-accept-confirm-yes"))
    await waitFor(() => expect(onDone).toHaveBeenCalledWith("success", expect.stringContaining("1/1"), true))

    onDone.mockClear()
    const adoptNoNum = vi.fn().mockResolvedValue(undefined)
    rerender(
      <ChapterDraftDockBatchAccept
        projectPath="/book/demo"
        drafts={noNumDrafts}
        adoptAndIngest={adoptNoNum}
        onDone={onDone}
      />,
    )
    fireEvent.click(screen.getByTestId("chapter-draft-batch-accept-btn"))
    fireEvent.click(screen.getByTestId("chapter-draft-batch-accept-confirm-yes"))
    await waitFor(() => expect(onDone).toHaveBeenCalledWith("success", expect.stringContaining("1/1"), true))
    expect(adoptNoNum).toHaveBeenCalledWith(expect.not.objectContaining({ chapterNumber: expect.anything() }))
  })
})
