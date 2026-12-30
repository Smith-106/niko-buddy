// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { CliffhangerSlicerDialog } from "./cliffhanger-slicer-dialog"
import type { ExecuteChapterSliceResult, UndoChapterSliceResult } from "@/lib/novel/planning"

const mocks = vi.hoisted(() => ({
  projectPath: "/mock/project" as string | null,
  executeChapterSliceToDrafts: vi.fn(),
  undoChapterSliceDrafts: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
    useWikiStore: (selector: (s: { project: { path: string } | null }) => unknown) =>
      selector({ project: mocks.projectPath ? { path: mocks.projectPath } : null }),
  }
})

vi.mock("@/lib/toast", () => ({
  toast: {
    success: mocks.toastSuccess,
    error: mocks.toastError,
    info: vi.fn(),
  },
}))

vi.mock("@/lib/novel/planning", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/planning")>()
  return {
    ...actual,
    executeChapterSliceToDrafts: mocks.executeChapterSliceToDrafts,
    undoChapterSliceDrafts: mocks.undoChapterSliceDrafts,
  }
})

function buildLongSample(): string {
  const filler = (lead: string, target: number) => {
    const unit = "林渊沿着湿滑石阶缓步前行，寒风掠过长廊，灯火明灭不定，暗处脚步声若有似无。"
    let s = lead
    while (s.replace(/\s+/g, "").length < target) s += unit
    return s
  }
  return [
    filler("雨夜三更，长街寂静，林渊独行至城南旧宅。", 1200),
    `${filler("两人盘点完账册各自散去，他松了一口气，洗漱完毕倒头便睡，一夜无话。", 1150)}一切如常，风平浪静。`,
    "房门轰然被踹开，寒光一闪剑锋已至喉间！林渊抬头看清来人腰间令牌，瞳孔骤缩——幕后主谋竟然是早已死去的师兄！“你究竟是谁？当年真相到底——”",
    filler("林渊侧身闪避，反手夺过长剑，雨幕中杀机骤起。", 1400),
    filler("远处钟楼传出急促钟声，今夜子时只剩最后三息，门外火把已将院落合围。", 1350),
  ].join("\n\n")
}

describe("CliffhangerSlicerDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.projectPath = "/mock/project"
  })

  afterEach(() => {
    cleanup()
  })

  it("渲染 Top-K 刀口推荐方案、Dry-Run 预览切换，且未勾选确认时禁止写入草稿", () => {
    render(
      <CliffhangerSlicerDialog
        open={true}
        onOpenChange={vi.fn()}
        initialText={buildLongSample()}
        defaultStartChapter={8}
      />,
    )

    expect(screen.getByText("期待感刀口智能断章切片")).toBeDefined()
    expect(screen.getByTestId("cliffhanger-plan-list")).toBeDefined()
    expect(screen.getByText(/方案 #1 · 拆为 2 章/)).toBeDefined()
    expect(screen.getByTestId("cliffhanger-dryrun-preview")).toBeDefined()
    expect(screen.getByText(/Dry-Run 预览：共 2 章（第 8 ~ 9 章），零磁盘写入/)).toBeDefined()

    const writeBtn = screen.getByRole("button", { name: /确认写入 2 份待审草稿/ }) as HTMLButtonElement
    expect(writeBtn.disabled).toBe(true)
    expect(mocks.executeChapterSliceToDrafts).not.toHaveBeenCalled()

    // 收起与重新展开 Dry-Run 预览
    fireEvent.click(screen.getByRole("button", { name: "收起 Dry-Run 预览" }))
    expect(screen.queryByTestId("cliffhanger-dryrun-preview")).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "展开 Dry-Run 预览" }))
    expect(screen.getByTestId("cliffhanger-dryrun-preview")).toBeDefined()
  })

  it("显式勾选确认后经 writeDraft 执行切片并支持单步撤销归档", async () => {
    const mockExecResult: ExecuteChapterSliceResult = {
      dryRun: false,
      written: true,
      sliceBatchId: "slice_demo_1234",
      lineage: {
        sliceBatchId: "slice_demo_1234",
        sourceSha256: "a".repeat(64),
        sourceLabel: "manual",
        cutParagraphIndices: [2],
        createdAt: 1_760_000_000_000,
        draftIds: ["draft_1", "draft_2"],
      },
      plan: {
        dryRun: true,
        totalChars: 5200,
        sliceCount: 2,
        startChapterNumber: 8,
        endChapterNumber: 9,
        corridor: { minChars: 2200, targetChars: 3000, maxChars: 4200 },
        cutParagraphIndices: [2],
        slices: [],
        warningCount: 0,
        warnings: [],
      },
      createdDrafts: [
        {
          draftId: "draft_1",
          chapterNumber: 8,
          chapterName: "第8章",
          charCount: 2500,
          draftPath: "/mock/project/.qm-drafts/draft_1.md",
          status: "draft",
          adoptionGateStatus: "unassessed",
        },
        {
          draftId: "draft_2",
          chapterNumber: 9,
          chapterName: "第9章",
          charCount: 2700,
          draftPath: "/mock/project/.qm-drafts/draft_2.md",
          status: "draft",
          adoptionGateStatus: "unassessed",
        },
      ],
      createdDraftIds: ["draft_1", "draft_2"],
    }
    mocks.executeChapterSliceToDrafts.mockResolvedValueOnce(mockExecResult)
    mocks.undoChapterSliceDrafts.mockResolvedValueOnce({
      sliceBatchId: "slice_demo_1234",
      archivedDraftIds: ["draft_1", "draft_2"],
      failedDrafts: [],
      allArchived: true,
    } satisfies UndoChapterSliceResult)

    const onSliced = vi.fn()
    render(
      <CliffhangerSlicerDialog
        open={true}
        onOpenChange={vi.fn()}
        initialText={buildLongSample()}
        defaultStartChapter={8}
        onSliced={onSliced}
      />,
    )

    const checkbox = screen.getByRole("checkbox") as HTMLInputElement
    expect(checkbox.checked).toBe(false)
    fireEvent.click(checkbox)
    expect(checkbox.checked).toBe(true)

    const writeBtn = screen.getByRole("button", { name: /确认写入 2 份待审草稿/ }) as HTMLButtonElement
    expect(writeBtn.disabled).toBe(false)
    fireEvent.click(writeBtn)

    await waitFor(() => {
      expect(mocks.executeChapterSliceToDrafts).toHaveBeenCalledWith(
        expect.objectContaining({
          projectPath: "/mock/project",
          startChapterNumber: 8,
          dryRun: false,
          confirmed: true,
        }),
      )
      expect(mocks.toastSuccess).toHaveBeenCalledWith(
        "已安全写入 2 份待审草稿（未修改正式章节），支持单步撤销。",
      )
      expect(onSliced).toHaveBeenCalledWith(mockExecResult)
    })

    expect(screen.getByTestId("cliffhanger-execution-banner")).toBeDefined()
    expect(screen.getByText(/已生成 2 份 pending 草稿（批次 slice_demo_1234）/)).toBeDefined()

    const undoBtn = screen.getByRole("button", { name: /单步撤销归档/ })
    fireEvent.click(undoBtn)

    await waitFor(() => {
      expect(mocks.undoChapterSliceDrafts).toHaveBeenCalledWith({
        projectPath: "/mock/project",
        draftIds: ["draft_1", "draft_2"],
        sliceBatchId: "slice_demo_1234",
      })
      expect(mocks.toastSuccess).toHaveBeenCalledWith("单步撤销完成：已归档标废 2 份切片草稿。")
    })
    expect(screen.getByText(/已单步撤销并归档 2 份切片草稿/)).toBeDefined()
  })

  it("写入失败时提示错误，且未打开项目时按钮保持禁用", async () => {
    mocks.executeChapterSliceToDrafts.mockRejectedValueOnce(new Error("写入失败"))
    render(
      <CliffhangerSlicerDialog
        open={true}
        onOpenChange={vi.fn()}
        initialText={buildLongSample()}
      />,
    )

    fireEvent.click(screen.getByRole("checkbox"))
    fireEvent.click(screen.getByRole("button", { name: /确认写入 2 份待审草稿/ }))

    await waitFor(() => {
      expect(mocks.toastError).toHaveBeenCalledWith("写入待审草稿失败：写入失败")
    })
    expect(screen.queryByTestId("cliffhanger-execution-banner")).toBeNull()

    cleanup()
    mocks.projectPath = null
    render(
      <CliffhangerSlicerDialog
        open={true}
        onOpenChange={vi.fn()}
        initialText={buildLongSample()}
      />,
    )
    fireEvent.click(screen.getByRole("checkbox"))
    const btn = screen.getByRole("button", { name: /确认写入 2 份待审草稿/ }) as HTMLButtonElement
    expect(btn.disabled).toBe(true)
  })

  it("切换不同 Top-K 方案或调整走廊参数会自动重置确认勾选，防止误落盘", () => {
    render(
      <CliffhangerSlicerDialog
        open={true}
        onOpenChange={vi.fn()}
        initialText={buildLongSample()}
        defaultStartChapter={5}
      />,
    )

    const checkbox = screen.getByRole("checkbox") as HTMLInputElement
    fireEvent.click(checkbox)
    expect(checkbox.checked).toBe(true)

    const planButtons = screen.getByTestId("cliffhanger-plan-list").querySelectorAll("button")
    expect(planButtons.length).toBeGreaterThanOrEqual(2)
    fireEvent.click(planButtons[1]!)
    expect(checkbox.checked).toBe(false)

    fireEvent.click(checkbox)
    expect(checkbox.checked).toBe(true)
    fireEvent.change(screen.getByLabelText("起始章号"), { target: { value: "20" } })
    expect(checkbox.checked).toBe(false)
    expect(screen.getByText(/第 20 ~ 21 章/)).toBeDefined()
  })
})
