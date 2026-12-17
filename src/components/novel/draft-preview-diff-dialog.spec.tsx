// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { ChapterDraft } from "@/lib/novel/control-plane"
import { DraftPreviewDiffDialog } from "./draft-preview-diff-dialog"

afterEach(() => cleanup())

const SAMPLE_DRAFT: ChapterDraft = {
  id: "draft_1",
  chapterName: "第1章 雾起",
  content: "第一行新正文\n第二行保持不变\n第三行新增内容",
  createdAt: 1_700_000_000_000,
  status: "draft",
}

describe("DraftPreviewDiffDialog", () => {
  it("preview 模式渲染草稿标题、字数与正文内容", () => {
    const onOpenChange = vi.fn()
    render(
      <DraftPreviewDiffDialog
        open={true}
        onOpenChange={onOpenChange}
        mode="preview"
        draft={SAMPLE_DRAFT}
      />,
    )

    expect(screen.getByTestId("draft-preview-diff-dialog")).toBeTruthy()
    expect(screen.getByTestId("draft-preview-body").textContent).toContain("第一行新正文")
    const closeButtons = screen.getAllByRole("button", { name: "关闭" })
    fireEvent.click(closeButtons[0]!)
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("diff 模式经 barrel diffLines 渲染逐行增删对比", () => {
    render(
      <DraftPreviewDiffDialog
        open={true}
        onOpenChange={vi.fn()}
        mode="diff"
        draft={SAMPLE_DRAFT}
        targetPath="/proj/wiki/chapters/chapter-001.md"
        existingContent={"第一行旧正文\n第二行保持不变"}
      />,
    )

    expect(screen.getByTestId("draft-diff-count").textContent).toContain("2")
    expect(screen.getByTestId("draft-diff-line-1").textContent).toContain("- 第一行旧正文")
    expect(screen.getByTestId("draft-diff-line-1").textContent).toContain("+ 第一行新正文")
    expect(screen.getByTestId("draft-diff-line-3").textContent).toContain("+ 第三行新增内容")
  })

  it("diff 模式无差异时展示一致提示；新建文件时展示新建提示；读取报错展示 alert", () => {
    const { rerender } = render(
      <DraftPreviewDiffDialog
        open={true}
        onOpenChange={vi.fn()}
        mode="diff"
        draft={SAMPLE_DRAFT}
        existingContent={SAMPLE_DRAFT.content}
      />,
    )
    expect(screen.getByTestId("draft-diff-no-changes")).toBeTruthy()

    rerender(
      <DraftPreviewDiffDialog
        open={true}
        onOpenChange={vi.fn()}
        mode="diff"
        draft={SAMPLE_DRAFT}
        existingContent={null}
      />,
    )
    expect(screen.getByTestId("draft-diff-new-file")).toBeTruthy()

    rerender(
      <DraftPreviewDiffDialog
        open={true}
        onOpenChange={vi.fn()}
        mode="diff"
        draft={SAMPLE_DRAFT}
        error="读取失败：permission denied"
      />,
    )
    const alert = screen.getByTestId("draft-diff-error")
    expect(alert.getAttribute("role")).toBe("alert")
    expect(alert.textContent).toContain("permission denied")
  })

  it("支持切换逐块审阅（Hunk Diff），按块接受/保留原稿并安全保存为新草稿", async () => {
    const onSaveMergedDraft = vi.fn().mockResolvedValue(undefined)
    render(
      <DraftPreviewDiffDialog
        open={true}
        onOpenChange={vi.fn()}
        mode="diff"
        draft={SAMPLE_DRAFT}
        targetPath="/proj/wiki/chapters/chapter-001.md"
        existingContent={"第一行旧正文\n第二行保持不变"}
        onSaveMergedDraft={onSaveMergedDraft}
      />,
    )

    fireEvent.click(screen.getByTestId("draft-diff-tab-hunk"))
    expect(screen.getByTestId("draft-hunk-diff-panel")).toBeTruthy()
    expect(screen.getByTestId("draft-hunk-summary").textContent).toContain("2")

    // 保留第 1 块原稿，接受第 2 块新增
    fireEvent.click(screen.getByTestId("draft-hunk-reject-hunk-1"))
    fireEvent.click(screen.getByTestId("draft-hunk-save-merged"))

    await vi.waitFor(() => {
      expect(screen.getByTestId("draft-hunk-status").textContent).toContain("草稿")
    })
    expect(onSaveMergedDraft).toHaveBeenCalledTimes(1)
    expect(onSaveMergedDraft).toHaveBeenCalledWith(
      SAMPLE_DRAFT,
      "第一行旧正文\n第二行保持不变\n第三行新增内容",
    )

    // 全部接受 & 全部保留原稿
    fireEvent.click(screen.getByTestId("draft-hunk-reject-all"))
    expect(screen.getByTestId("draft-hunk-card-hunk-2").getAttribute("data-hunk-decision")).toBe("reject")
    fireEvent.click(screen.getByTestId("draft-hunk-accept-all"))
    expect(screen.getByTestId("draft-hunk-card-hunk-1").getAttribute("data-hunk-decision")).toBe("accept")

    // 切回全文对比视图
    fireEvent.click(screen.getByTestId("draft-diff-tab-full"))
    expect(screen.getByTestId("draft-diff-line-1")).toBeTruthy()
  })

  it("逐块保存新草稿报错时展示 alert 状态", async () => {
    const onSaveMergedDraft = vi.fn().mockRejectedValue(new Error("disk full"))
    render(
      <DraftPreviewDiffDialog
        open={true}
        onOpenChange={vi.fn()}
        mode="diff"
        draft={SAMPLE_DRAFT}
        existingContent={"第一行旧正文\n第二行保持不变"}
        onSaveMergedDraft={onSaveMergedDraft}
      />,
    )
    fireEvent.click(screen.getByTestId("draft-diff-tab-hunk"))
    fireEvent.click(screen.getByTestId("draft-hunk-save-merged"))
    await vi.waitFor(() => {
      expect(screen.getByTestId("draft-hunk-status").getAttribute("role")).toBe("alert")
    })
    expect(screen.getByTestId("draft-hunk-status").textContent).toContain("disk full")
  })

  it("支持复制逐块合并正文（成功与剪贴板报错两分支），未传 onSaveMergedDraft 时隐藏保存按钮", async () => {
    const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("clipboard denied"))
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    })

    render(
      <DraftPreviewDiffDialog
        open={true}
        onOpenChange={vi.fn()}
        mode="diff"
        draft={{ ...SAMPLE_DRAFT, content: "第二行保持不变" }}
        existingContent={"第一行旧正文\n第二行保持不变"}
      />,
    )
    fireEvent.click(screen.getByTestId("draft-diff-tab-hunk"))
    expect(screen.queryByTestId("draft-hunk-save-merged")).toBeNull()

    fireEvent.click(screen.getByTestId("draft-hunk-copy-merged"))
    await vi.waitFor(() => {
      expect(screen.getByTestId("draft-hunk-status").textContent).toContain("剪贴板")
    })

    fireEvent.click(screen.getByTestId("draft-hunk-copy-merged"))
    await vi.waitFor(() => {
      expect(screen.getByTestId("draft-hunk-status").getAttribute("role")).toBe("alert")
    })
    expect(screen.getByTestId("draft-hunk-status").textContent).toContain("clipboard denied")
  })
})
