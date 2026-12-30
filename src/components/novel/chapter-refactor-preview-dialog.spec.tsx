// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors
// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { fireEvent, render, screen, setupDomGlobals, waitFor } from "@/test-helpers/component-test-utils"
import "@/i18n"
import type { FileNode } from "@/types/wiki"
import type { ChapterRefactorScanInput } from "@/lib/novel/chapter"
import { ChapterRefactorPreviewDialog } from "./chapter-refactor-preview-dialog"

const fsMocks = vi.hoisted(() => ({
  listDirectory: vi.fn<(path: string, opts?: { maxDepth?: number }) => Promise<FileNode[]>>(),
  readFile: vi.fn<(path: string) => Promise<string>>(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    listDirectory: fsMocks.listDirectory,
    readFile: fsMocks.readFile,
  }
})

function buildDialogFixture(): ChapterRefactorScanInput {
  return {
    projectPath: "C:/books/ui-demo",
    existingChapters: [1, 2, 3, 4],
    documents: [
      {
        path: "chapters/ch-001.md",
        kind: "chapter",
        chapterNumber: 1,
        content: "# 第一章\n这里提及第三章和第 4 章的伏笔。",
      },
      {
        path: "chapters/ch-003.md",
        kind: "chapter",
        chapterNumber: 3,
        content: "# 第三章\n正文承接。",
      },
      {
        path: "outline/book-outline.md",
        kind: "outline",
        content: "大纲要求第三章触发危机。",
      },
    ],
    snapshots: [
      { path: ".novel/snapshots/002.snapshot.json", chapterNumber: 2 },
      { path: ".novel/snapshots/003.snapshot.json", chapterNumber: 3 },
      { path: ".novel/snapshots/004.snapshot.json", chapterNumber: 4 },
    ],
    domainContainers: {
      characters: {
        version: 1,
        domain: "characters",
        characterStates: {
          characters: [{ characterName: "林烬", lastUpdatedChapter: 3, chapterSnapshots: { "3": {} } }],
        },
      },
      plot: {
        version: 1,
        domain: "plot",
        foreshadowing: {
          items: [{ id: "f1", name: "寒霜剑", plantedChapter: 2, advancedChapters: [3, 4] }],
        },
      },
      ledgers: {
        version: 1,
        domain: "ledgers",
        particleLedger: {
          entries: [{ kind: "money", character: "林烬", name: "银两", chapter: 3 }],
        },
      },
      summaries: {
        version: 1,
        domain: "summaries",
        chapterSummaries: {
          entries: [{ chapter: 3, happened: "遇袭" }],
        },
      },
    },
    timeline: {
      version: 1,
      entries: [{ chapterNumber: 3, event: "城门遇袭" }],
    },
    outlineModel: {
      schemaVersion: 2,
      volumes: [{ number: 1, title: "第一卷", chapters: [{ id: "v01c003", volume: 1, chapter: 3, title: "暗流" }] }],
    },
  }
}

describe("ChapterRefactorPreviewDialog", () => {
  beforeEach(() => {
    setupDomGlobals()
    vi.clearAllMocks()
  })

  afterEach(() => {
    cleanup()
  })

  it("支持插章/拆章/并章/重编号四种模式切换并实时更新影响矩阵与只读 JSON 导出", async () => {
    const onExportPlanJson = vi.fn()
    const onCopySummary = vi.fn()

    render(
      <ChapterRefactorPreviewDialog
        open
        onOpenChange={vi.fn()}
        projectPath="C:/books/ui-demo"
        initialScanInput={buildDialogFixture()}
        onExportPlanJson={onExportPlanJson}
        onCopySummary={onCopySummary}
      />,
    )

    // 显式只读预览提示，且无执行写盘按钮
    expect(screen.getByTestId("chapter-refactor-readonly-banner")).toHaveTextContent("只读预览模式")
    expect(screen.getByTestId("chapter-refactor-metric-snapshots")).toHaveTextContent("3")
    expect(screen.getByTestId("chapter-refactor-metric-foreshadowing")).toHaveTextContent("1")
    expect(screen.getByTestId("chapter-refactor-metric-characters")).toHaveTextContent("1")
    expect(screen.getAllByTestId("chapter-refactor-cross-ref-item")).toHaveLength(4)

    // 勾选「仅看正文章节」过滤大纲引用
    fireEvent.click(screen.getByTestId("chapter-refactor-refs-chapters-only"))
    expect(screen.getAllByTestId("chapter-refactor-cross-ref-item")).toHaveLength(3)

    // 切换到拆章模式
    fireEvent.click(screen.getByTestId("chapter-refactor-mode-split"))
    fireEvent.change(screen.getByTestId("chapter-refactor-split-target"), { target: { value: "3" } })
    fireEvent.change(screen.getByTestId("chapter-refactor-split-parts"), { target: { value: "2" } })
    expect(screen.getByTestId("chapter-refactor-remap-table")).toHaveTextContent("split_primary")
    expect(screen.getByTestId("chapter-refactor-remap-table")).toHaveTextContent("split_extra")

    // 切换到并章模式
    fireEvent.click(screen.getByTestId("chapter-refactor-mode-merge"))
    fireEvent.change(screen.getByTestId("chapter-refactor-merge-sources"), { target: { value: "2, 3" } })
    expect(screen.getByTestId("chapter-refactor-remap-table")).toHaveTextContent("merged_into")

    // 切换到重编号模式
    fireEvent.click(screen.getByTestId("chapter-refactor-mode-renumber"))
    fireEvent.change(screen.getByTestId("chapter-refactor-renumber-start"), { target: { value: "10" } })
    expect(screen.getByTestId("chapter-refactor-remap-table")).toHaveTextContent("第10章")

    // 复制清单摘要
    fireEvent.click(screen.getByTestId("chapter-refactor-copy-btn"))
    await waitFor(() => {
      expect(onCopySummary).toHaveBeenCalledTimes(1)
    })
    expect(onCopySummary.mock.calls[0]?.[0]).toContain("操作类型：renumber")

    // 导出只读 JSON 计划
    fireEvent.click(screen.getByTestId("chapter-refactor-export-json-btn"))
    expect(onExportPlanJson).toHaveBeenCalledTimes(1)
    const exportedJson = JSON.parse(onExportPlanJson.mock.calls[0]?.[0] as string) as {
      readonlyPreviewOnly: boolean
      remapTable: { operation: { kind: string } }
    }
    expect(exportedJson.readonlyPreviewOnly).toBe(true)
    expect(exportedJson.remapTable.operation.kind).toBe("renumber")
  })

  it("未传 initialScanInput 时自动只读扫描磁盘并在扫描失败时展示错误提示", async () => {
    const root = "C:/books/auto-scan"
    fsMocks.listDirectory.mockResolvedValueOnce([
      {
        name: "chapters",
        path: `${root}/chapters`,
        is_dir: true,
        children: [{ name: "ch-002.md", path: `${root}/chapters/ch-002.md`, is_dir: false }],
      },
    ])
    fsMocks.readFile.mockImplementation(async (p) => {
      if (p.endsWith("ch-002.md")) return "# 第二章\n正文。"
      throw new Error(`ENOENT: ${p}`)
    })

    render(
      <ChapterRefactorPreviewDialog open onOpenChange={vi.fn()} projectPath={root} />,
    )

    await waitFor(() => {
      expect(screen.getByTestId("chapter-refactor-plan-body")).toBeInTheDocument()
    })
    expect(screen.getByTestId("chapter-refactor-metric-chapters")).toHaveTextContent("1")

    // 再次点击重新扫描失败时展示错误横幅
    fsMocks.listDirectory.mockRejectedValueOnce(new Error("EACCES: permission denied"))
    fireEvent.click(screen.getByTestId("chapter-refactor-rescan-btn"))
    await waitFor(() => {
      expect(screen.getByTestId("chapter-refactor-scan-error")).toHaveTextContent("permission denied")
    })
  })

  it("剪贴板写入失败时保持未复制态并展示错误反馈，不误报已复制", async () => {
    const originalClipboard = navigator.clipboard
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: vi.fn(async () => {
          throw new Error("clipboard denied")
        }),
      },
    })

    try {
      render(
        <ChapterRefactorPreviewDialog
          open
          onOpenChange={vi.fn()}
          projectPath="C:/books/ui-demo"
          initialScanInput={buildDialogFixture()}
        />,
      )

      fireEvent.click(screen.getByTestId("chapter-refactor-copy-btn"))
      expect(await screen.findByTestId("chapter-refactor-copy-error")).toBeTruthy()
      expect(screen.getByTestId("chapter-refactor-copy-btn")).toHaveTextContent("复制清单摘要")
      expect(screen.getByTestId("chapter-refactor-copy-btn")).not.toHaveTextContent("已复制清单")
    } finally {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: originalClipboard,
      })
    }
  })
})
