// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { MainControlStep } from "@/lib/novel/control-plane"
import {
  ChapterDraftPendingApproval,
  resolvePendingApprovalTargetPath,
} from "./chapter-draft-pending-approval"

afterEach(() => cleanup())

function makeStep(overrides: Partial<MainControlStep> = {}): MainControlStep {
  return {
    callId: "call-1",
    name: "director_commit_phase",
    params: { phase: "stage2", summary: "推进第二阶段导演状态" },
    status: "approval_required",
    preview: "- 工具：director_commit_phase\n- 目标文件：.novel/director-pipeline.json\n- 推进阶段：Stage 2 场景统筹",
    at: 1000,
    ...overrides,
  }
}

describe("ChapterDraftPendingApproval", () => {
  it("steps 为空时不渲染待确认区域", () => {
    const { container } = render(
      <ChapterDraftPendingApproval steps={[]} onApprove={vi.fn()} onReject={vi.fn()} />,
    )
    expect(container.firstChild).toBeNull()
    expect(screen.queryByTestId("chapter-draft-pending-approval")).toBeNull()
  })

  it("渲染 Stage 2 规划写入与章节草稿写入预览，且默认不触发静默写入", () => {
    const onApprove = vi.fn()
    const onReject = vi.fn()
    const steps: MainControlStep[] = [
      makeStep({ callId: "s-phase", name: "director_commit_phase" }),
      makeStep({
        callId: "s-compass",
        name: "compass_update",
        preview: undefined,
        params: { theme: "代价与真相", arc: "暗潮升级" },
      }),
      makeStep({
        callId: "s-subplot",
        name: "subplot_upsert",
        preview: undefined,
        params: { id: "sub-1", title: "旧城密函" },
      }),
      makeStep({
        callId: "s-char",
        name: "character_upsert",
        preview: undefined,
        params: { name: "沈鸢" },
      }),
      makeStep({
        callId: "s-draft",
        name: "write_chapter",
        preview: "- 章节：第5章\n- 目标文件：.qm-drafts/ch5.md\n- 摘要：新增第 5 章雨夜对峙草稿",
        params: { chapterNumber: 5 },
      }),
    ]

    render(<ChapterDraftPendingApproval steps={steps} onApprove={onApprove} onReject={onReject} />)

    expect(screen.getByTestId("chapter-draft-pending-approval")).toBeTruthy()
    expect(screen.getByTestId("pending-approval-target-s-phase").textContent).toBe(".novel/director-pipeline.json")
    expect(screen.getByTestId("pending-approval-target-s-compass").textContent).toBe(".novel/story-compass.json")
    expect(screen.getByTestId("pending-approval-target-s-subplot").textContent).toBe(".novel/subplot-board.json")
    expect(screen.getByTestId("pending-approval-target-s-char").textContent).toBe("wiki/entities/characters/沈鸢.md")
    expect(screen.getByTestId("pending-approval-target-s-draft").textContent).toBe(".qm-drafts/ch5.md")
    expect(screen.getByTestId("pending-approval-kind-s-phase").textContent).toContain("Stage 2")
    expect(screen.getByTestId("pending-approval-kind-s-draft").textContent).toContain("章节草稿")
    expect(screen.getByTestId("pending-approval-summary-s-phase").textContent).toContain("Stage 2 场景统筹")
    expect(screen.getByTestId("pending-approval-summary-s-compass").textContent).toContain("代价与真相")

    expect(onApprove).not.toHaveBeenCalled()
    expect(onReject).not.toHaveBeenCalled()
  })

  it("点击确认或拒绝分别触发对应回调，且 busyCallId 非空时禁用按钮", () => {
    const onApprove = vi.fn()
    const onReject = vi.fn()
    const stepA = makeStep({ callId: "c-a" })
    const stepB = makeStep({ callId: "c-b", name: "compass_update", preview: undefined })

    const { rerender } = render(
      <ChapterDraftPendingApproval steps={[stepA, stepB]} onApprove={onApprove} onReject={onReject} />,
    )

    fireEvent.click(screen.getByTestId("pending-approval-confirm-c-a"))
    expect(onApprove).toHaveBeenCalledTimes(1)
    expect(onApprove).toHaveBeenCalledWith(stepA)

    fireEvent.click(screen.getByTestId("pending-approval-reject-c-b"))
    expect(onReject).toHaveBeenCalledTimes(1)
    expect(onReject).toHaveBeenCalledWith(stepB)

    rerender(
      <ChapterDraftPendingApproval
        steps={[stepA, stepB]}
        busyCallId="c-a"
        onApprove={onApprove}
        onReject={onReject}
      />,
    )
    expect((screen.getByTestId("pending-approval-confirm-c-a") as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByTestId("pending-approval-confirm-c-a").textContent).toContain("写入中")
    expect((screen.getByTestId("pending-approval-reject-c-b") as HTMLButtonElement).disabled).toBe(true)
  })

  it("resolvePendingApprovalTargetPath 能标准化目标路径并兜底 write_chapter", () => {
    expect(
      resolvePendingApprovalTargetPath(
        makeStep({ preview: "- 目标文件：.novel\\story-compass.json", params: {} }),
      ),
    ).toBe(".novel/story-compass.json")
    expect(
      resolvePendingApprovalTargetPath(
        makeStep({ name: "write_chapter", preview: undefined, params: { chapterNumber: 9 } }),
      ),
    ).toBe(".qm-drafts/ch9.md")
  })
})
