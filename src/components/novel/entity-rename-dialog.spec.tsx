// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors
// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { fireEvent, render, screen, setupDomGlobals, waitFor } from "@/test-helpers/component-test-utils"
import "@/i18n"
import type { FileNode } from "@/types/wiki"
import { EntityRenameDialog } from "./entity-rename-dialog"

const fsMocks = vi.hoisted(() => ({
  listDirectory: vi.fn<(path: string, opts?: { maxDepth?: number }) => Promise<FileNode[]>>(),
  readFile: vi.fn<(path: string) => Promise<string>>(),
  writeFileAtomic: vi.fn<(path: string, contents: string) => Promise<void>>(),
  runCanonHistoryBackfill: vi.fn<(projectPath: string) => Promise<unknown>>(),
  syncWikiIndex: vi.fn<(projectPath: string) => Promise<unknown>>(),
}))

vi.mock("@/lib/novel/canon", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/canon")>()
  return {
    ...actual,
    runCanonHistoryBackfill: fsMocks.runCanonHistoryBackfill,
    syncWikiIndex: fsMocks.syncWikiIndex,
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    listDirectory: fsMocks.listDirectory,
    readFile: fsMocks.readFile,
    writeFileAtomic: fsMocks.writeFileAtomic,
  }
})

describe("EntityRenameDialog", () => {
  beforeEach(() => {
    setupDomGlobals()
    vi.clearAllMocks()
    fsMocks.writeFileAtomic.mockResolvedValue(undefined)
    fsMocks.runCanonHistoryBackfill.mockResolvedValue({ consistent: true })
    fsMocks.syncWikiIndex.mockResolvedValue({ updated: true })
  })

  afterEach(() => {
    cleanup()
  })

  it("扫描项目 Markdown/JSON 文件生成预览、跳过受保护目录与不可读文件，并原子写回", async () => {
    const root = "C:/books/demo"
    const tree: FileNode[] = [
      {
        name: "QM",
        path: `${root}/QM`,
        is_dir: true,
        children: [
          {
            name: "chapters",
            path: `${root}/QM/chapters`,
            is_dir: true,
            children: [
              { name: "ch-001.md", path: `${root}/QM/chapters/ch-001.md`, is_dir: false },
              { name: "broken.md", path: `${root}/QM/chapters/broken.md`, is_dir: false },
            ],
          },
        ],
      },
      {
        name: "wiki",
        path: `${root}/wiki`,
        is_dir: true,
        children: [
          { name: "cast.json", path: `${root}/wiki/cast.json`, is_dir: false },
        ],
      },
      {
        name: ".qm-drafts",
        path: `${root}/.qm-drafts`,
        is_dir: true,
        children: [
          { name: "draft.md", path: `${root}/.qm-drafts/draft.md`, is_dir: false },
        ],
      },
      {
        name: ".novel",
        path: `${root}/.novel`,
        is_dir: true,
        children: [
          { name: "status.json", path: `${root}/.novel/status.json`, is_dir: false },
        ],
      },
    ]

    const diskContents: Record<string, string> = {
      [`${root}/QM/chapters/ch-001.md`]: "# 第一章\n林烬推开了旧门，林烬回头望去。",
      [`${root}/wiki/cast.json`]: JSON.stringify({ name: "林烬", aliases: ["林烬"] }, null, 2),
    }

    fsMocks.listDirectory.mockResolvedValue(tree)
    fsMocks.readFile.mockImplementation(async (filePath) => {
      if (filePath.endsWith("broken.md")) throw new Error("EACCES: cannot read")
      const hit = diskContents[filePath]
      if (hit === undefined) throw new Error(`ENOENT: ${filePath}`)
      return hit
    })

    const onRenamed = vi.fn()
    render(
      <EntityRenameDialog
        open
        onOpenChange={vi.fn()}
        projectPath={root}
        initialOldName="林烬"
        onRenamed={onRenamed}
      />,
    )

    expect(screen.getByTestId("entity-rename-old-input")).toHaveValue("林烬")
    expect(screen.getByTestId("entity-rename-preview-btn")).toBeDisabled()
    expect(screen.getByTestId("entity-rename-apply-btn")).toBeDisabled()

    fireEvent.change(screen.getByTestId("entity-rename-new-input"), { target: { value: "沈烬" } })
    fireEvent.click(screen.getByTestId("entity-rename-preview-btn"))

    await waitFor(() => {
      expect(screen.getByTestId("entity-rename-preview")).toBeInTheDocument()
    })

    expect(screen.getByTestId("entity-rename-summary-counts").textContent).toContain("2")
    expect(screen.getByTestId("entity-rename-summary-counts").textContent).toContain("4")
    expect(screen.getByTestId("entity-rename-skipped-count").textContent).toContain("1")
    expect(screen.getAllByTestId("entity-rename-file-card")).toHaveLength(2)

    fireEvent.click(screen.getByTestId("entity-rename-apply-btn"))

    await waitFor(() => {
      expect(screen.getByTestId("entity-rename-result")).toBeInTheDocument()
    })

    expect(fsMocks.writeFileAtomic).toHaveBeenCalledTimes(2)
    expect(fsMocks.writeFileAtomic).toHaveBeenCalledWith(
      `${root}/QM/chapters/ch-001.md`,
      "# 第一章\n沈烬推开了旧门，沈烬回头望去。",
    )
    expect(onRenamed).toHaveBeenCalledWith(
      expect.objectContaining({
        oldName: "林烬",
        newName: "沈烬",
        updatedFiles: [`${root}/QM/chapters/ch-001.md`, `${root}/wiki/cast.json`],
        skippedCount: 1,
        conflicts: [],
        totalMatches: 4,
      }),
    )
  })

  it("检测到预览后文件已被外部修改时安全跳过该文件并报告冲突", async () => {
    const root = "C:/books/conflict"
    fsMocks.listDirectory.mockResolvedValue([
      { name: "ch-001.md", path: `${root}/ch-001.md`, is_dir: false },
      { name: "ch-002.md", path: `${root}/ch-002.md`, is_dir: false },
    ])

    let ch1Content = "林烬出场。"
    const ch2Content = "林烬离去。"
    fsMocks.readFile.mockImplementation(async (filePath) => {
      if (filePath.endsWith("ch-001.md")) return ch1Content
      return ch2Content
    })

    const onRenamed = vi.fn()
    render(
      <EntityRenameDialog
        open
        onOpenChange={vi.fn()}
        projectPath={root}
        initialOldName="林烬"
        onRenamed={onRenamed}
      />,
    )

    fireEvent.change(screen.getByTestId("entity-rename-new-input"), { target: { value: "沈烬" } })
    fireEvent.click(screen.getByTestId("entity-rename-preview-btn"))
    await waitFor(() => {
      expect(screen.getByTestId("entity-rename-apply-btn")).not.toBeDisabled()
    })

    // 模拟预览后外部编辑器改动 ch-001.md
    ch1Content = "林烬出场（外部已手动改写）。"
    fireEvent.click(screen.getByTestId("entity-rename-apply-btn"))

    await waitFor(() => {
      expect(screen.getByTestId("entity-rename-conflicts")).toBeInTheDocument()
    })

    expect(fsMocks.writeFileAtomic).toHaveBeenCalledTimes(1)
    expect(fsMocks.writeFileAtomic).toHaveBeenCalledWith(`${root}/ch-002.md`, "沈烬离去。")
    expect(screen.getByTestId("entity-rename-conflicts").textContent).toContain("ch-001.md")
    expect(onRenamed).toHaveBeenCalledWith(
      expect.objectContaining({
        updatedFiles: [`${root}/ch-002.md`],
        conflicts: ["ch-001.md"],
      }),
    )
  })

  it("扫描遇到高频错误码时展示结构化恢复建议，零命中时展示友好空态", async () => {
    const root = "C:/books/empty"
    fsMocks.listDirectory.mockRejectedValueOnce(new Error("PermissionDenied: EACCES"))

    render(
      <EntityRenameDialog
        open
        onOpenChange={vi.fn()}
        projectPath={root}
        initialOldName="林烬"
      />,
    )

    fireEvent.change(screen.getByTestId("entity-rename-new-input"), { target: { value: "沈烬" } })
    fireEvent.click(screen.getByTestId("entity-rename-preview-btn"))

    await waitFor(() => {
      expect(screen.getByTestId("entity-rename-error")).toBeInTheDocument()
    })
    expect(screen.getByTestId("entity-rename-error-title").textContent).toContain("权限")

    // 第二次扫描成功但零命中
    fsMocks.listDirectory.mockResolvedValueOnce([
      { name: "ch-001.md", path: `${root}/ch-001.md`, is_dir: false },
    ])
    fsMocks.readFile.mockResolvedValueOnce("这里没有目标角色名。")
    fireEvent.click(screen.getByTestId("entity-rename-preview-btn"))

    await waitFor(() => {
      expect(screen.getByTestId("entity-rename-no-matches")).toBeInTheDocument()
    })
    expect(screen.getByTestId("entity-rename-apply-btn")).toBeDisabled()
  })

  it("#176.2: 勾选 includeDrafts 与 rebuildCanonIndex 后同步更新待审草稿并重建 Canon 索引", async () => {
    const root = "C:/books/drafts-rebuild"
    fsMocks.listDirectory.mockResolvedValue([
      {
        name: "QM",
        path: `${root}/QM`,
        is_dir: true,
        children: [
          {
            name: "chapters",
            path: `${root}/QM/chapters`,
            is_dir: true,
            children: [
              { name: "ch-001.md", path: `${root}/QM/chapters/ch-001.md`, is_dir: false },
            ],
          },
        ],
      },
      {
        name: ".qm-drafts",
        path: `${root}/.qm-drafts`,
        is_dir: true,
        children: [
          { name: "draft-002.md", path: `${root}/.qm-drafts/draft-002.md`, is_dir: false },
        ],
      },
    ])
    const contents: Record<string, string> = {
      [`${root}/QM/chapters/ch-001.md`]: "林烬在城门停步。",
      [`${root}/.qm-drafts/draft-002.md`]: "待审草稿里的林烬转身离去。",
    }
    fsMocks.readFile.mockImplementation(async (p) => {
      const hit = contents[p]
      if (hit === undefined) throw new Error(`ENOENT: ${p}`)
      return hit
    })

    const onRenamed = vi.fn()
    render(
      <EntityRenameDialog
        open
        onOpenChange={vi.fn()}
        projectPath={root}
        initialOldName="林烬"
        onRenamed={onRenamed}
      />,
    )

    // 默认两个选项均关闭
    const draftsCheckbox = screen.getByTestId("entity-rename-include-drafts") as HTMLInputElement
    const rebuildCheckbox = screen.getByTestId("entity-rename-rebuild-canon") as HTMLInputElement
    expect(draftsCheckbox.checked).toBe(false)
    expect(rebuildCheckbox.checked).toBe(false)

    fireEvent.click(draftsCheckbox)
    fireEvent.click(rebuildCheckbox)
    fireEvent.change(screen.getByTestId("entity-rename-new-input"), { target: { value: "沈烬" } })
    fireEvent.click(screen.getByTestId("entity-rename-preview-btn"))

    await waitFor(() => {
      expect(screen.getAllByTestId("entity-rename-file-card")).toHaveLength(2)
    })

    fireEvent.click(screen.getByTestId("entity-rename-apply-btn"))

    await waitFor(() => {
      expect(screen.getByTestId("entity-rename-canon-rebuilt")).toBeInTheDocument()
    })

    expect(fsMocks.writeFileAtomic).toHaveBeenCalledWith(
      `${root}/.qm-drafts/draft-002.md`,
      "待审草稿里的沈烬转身离去。",
    )
    expect(fsMocks.syncWikiIndex).toHaveBeenCalledWith(root)
    expect(fsMocks.runCanonHistoryBackfill).toHaveBeenCalledWith(root)
    expect(onRenamed).toHaveBeenCalledWith(
      expect.objectContaining({
        updatedFiles: [`${root}/QM/chapters/ch-001.md`, `${root}/.qm-drafts/draft-002.md`],
        canonIndexRebuilt: true,
      }),
    )
  })
})
