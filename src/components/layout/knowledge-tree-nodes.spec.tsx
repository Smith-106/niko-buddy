// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, render, screen } from "@testing-library/react"
import type { FileNode } from "@/types/wiki"
import { filterChapterTreeNodes } from "./chapter-tree-filter"
import { KnowledgeTreeNodes } from "./knowledge-tree-nodes"
import type { WikiPageInfo } from "./knowledge-tree-helpers"

afterEach(() => {
  cleanup()
})

function buildFixtures() {
  const nodes: FileNode[] = [
    {
      name: "第一卷 启程",
      path: "/proj/wiki/chapters/vol1",
      is_dir: true,
      children: [
        { name: "ch-001.md", path: "/proj/wiki/chapters/vol1/ch-001.md", is_dir: false },
        { name: "ch-002.md", path: "/proj/wiki/chapters/vol1/ch-002.md", is_dir: false },
      ],
    },
    {
      name: "第二卷 惊雷",
      path: "/proj/wiki/chapters/vol2",
      is_dir: true,
      children: [
        { name: "ch-003.md", path: "/proj/wiki/chapters/vol2/ch-003.md", is_dir: false },
      ],
    },
  ]

  const pageInfoByPath = new Map<string, WikiPageInfo>([
    [
      "/proj/wiki/chapters/vol1/ch-001.md",
      { path: "/proj/wiki/chapters/vol1/ch-001.md", title: "第1章 夜雨初逢", type: "chapter", status: "final", tags: [] },
    ],
    [
      "/proj/wiki/chapters/vol1/ch-002.md",
      { path: "/proj/wiki/chapters/vol1/ch-002.md", title: "第2章 破晓问剑", type: "chapter", status: "draft", tags: [] },
    ],
    [
      "/proj/wiki/chapters/vol2/ch-003.md",
      { path: "/proj/wiki/chapters/vol2/ch-003.md", title: "第3章 雷鸣九霄", type: "chapter", status: "final", tags: [] },
    ],
  ])

  return { nodes, pageInfoByPath }
}

describe("KnowledgeTreeNodes (#209-14)", () => {
  it("auto-expands matched collapsed volume folders when chapter filter is active and restores collapsed state once cleared", () => {
    const { nodes, pageInfoByPath } = buildFixtures()
    const collapsedFolders = {
      "/proj/wiki/chapters/vol1": true,
      "/proj/wiki/chapters/vol2": true,
    }
    const noop = vi.fn()
    const baseProps = {
      filterType: "chapter" as const,
      pageInfoByPath,
      sortedChapterPages: [...pageInfoByPath.values()],
      collapsedFolders,
      selectedFile: null,
      armedPath: null,
      deletingPath: null,
      renamingPath: null,
      renameValue: "",
      renamingBusy: false,
      dragSource: null,
      dragInsertIndex: null,
      isDragging: false,
      onToggleFolder: noop,
      onOpenCreateMenu: noop,
      onPageClick: noop,
      onPageContextMenu: noop,
      onItemPointerDown: noop,
      onDeleteClick: noop,
      onRenameValueChange: noop,
      onSubmitRename: noop,
      onCancelRename: noop,
    }

    // 1. 未筛选：保持原引用且已折叠分卷隐藏子章节
    const unfiltered = filterChapterTreeNodes(nodes, pageInfoByPath, { keyword: "", status: "all" })
    expect(unfiltered).toBe(nodes)
    const { rerender } = render(<KnowledgeTreeNodes {...baseProps} nodes={unfiltered} />)
    expect(screen.getByText("第一卷 启程")).toBeTruthy()
    expect(screen.queryByText("第1章 夜雨初逢")).toBeNull()

    // 2. 筛选激活：命中已折叠分卷中的「夜雨」时自动展开该分卷，直接展示匹配章节
    const filtered = filterChapterTreeNodes(nodes, pageInfoByPath, { keyword: "夜雨", status: "all" })
    rerender(<KnowledgeTreeNodes {...baseProps} nodes={filtered} />)
    expect(screen.getByText("第一卷 启程")).toBeTruthy()
    expect(screen.getByText("第1章 夜雨初逢")).toBeTruthy()
    expect(screen.queryByText("第二卷 惊雷")).toBeNull()
    // 原 collapsedFolders 未被破坏
    expect(collapsedFolders["/proj/wiki/chapters/vol1"]).toBe(true)

    // 3. 清除筛选：恢复用户原本的折叠状态
    rerender(<KnowledgeTreeNodes {...baseProps} nodes={unfiltered} />)
    expect(screen.queryByText("第1章 夜雨初逢")).toBeNull()
  })
})
