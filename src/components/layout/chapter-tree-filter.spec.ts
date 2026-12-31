// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import type { FileNode } from "@/types/wiki"
import {
  computeFolderWordTotals,
  filterChapterTreeNodes,
  hasActiveChapterFilter,
  isAutoExpandedFilteredFolder,
  isFilteredChapterTree,
  type ChapterTreePageMeta,
} from "./chapter-tree-filter"

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    Object.freeze(value)
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key])
    }
  }
  return value
}

function buildSampleTree(): {
  nodes: FileNode[]
  meta: Map<string, ChapterTreePageMeta>
} {
  const nodes: FileNode[] = [
    {
      name: "第一卷 启程",
      path: "/proj/wiki/chapters/vol1",
      is_dir: true,
      children: [
        {
          name: "ch-001.md",
          path: "/proj/wiki/chapters/vol1/ch-001.md",
          is_dir: false,
        },
        {
          name: "序幕支线",
          path: "/proj/wiki/chapters/vol1/arc-a",
          is_dir: true,
          children: [
            {
              name: "ch-002.md",
              path: "/proj/wiki/chapters/vol1/arc-a/ch-002.md",
              is_dir: false,
            },
            {
              name: "cover.png",
              path: "/proj/wiki/chapters/vol1/arc-a/cover.png",
              is_dir: false,
            },
          ],
        },
      ],
    },
    {
      name: "第二卷 惊雷",
      path: "/proj/wiki/chapters/vol2",
      is_dir: true,
      children: [
        {
          name: "ch-003.md",
          path: "/proj/wiki/chapters/vol2/ch-003.md",
          is_dir: false,
        },
      ],
    },
    {
      name: "第三卷 待写空卷",
      path: "/proj/wiki/chapters/vol3-empty",
      is_dir: true,
      children: [],
    },
    {
      name: "epilogue.md",
      path: "/proj/wiki/chapters/epilogue.md",
      is_dir: false,
    },
  ]

  const meta = new Map<string, ChapterTreePageMeta>([
    [
      "/proj/wiki/chapters/vol1/ch-001.md",
      { title: "第1章 夜雨初逢", status: "final", wordCount: 3200, tags: ["雨夜"] },
    ],
    [
      "/proj/wiki/chapters/vol1/arc-a/ch-002.md",
      { title: "Chapter 2 Dragon Gate", status: "revised", wordCount: 2800, tags: ["battle"] },
    ],
    [
      "/proj/wiki/chapters/vol2/ch-003.md",
      { title: "第3章 雷鸣破晓", status: "draft", wordCount: 1500, tags: ["伏笔"] },
    ],
    [
      "/proj/wiki/chapters/epilogue.md",
      { title: "尾声 归途", wordCount: 900 }, // 无显式 status 默认按 draft 处理
    ],
  ])

  return { nodes, meta }
}

describe("chapter-tree-filter", () => {
  it("supports case-insensitive English and Chinese keyword matching while preserving ancestor folders", () => {
    const { nodes, meta } = buildSampleTree()
    deepFreeze(nodes)

    const zhResult = filterChapterTreeNodes(nodes, meta, { keyword: "夜雨", status: "all" })
    expect(zhResult).toHaveLength(1)
    expect(zhResult[0]?.path).toBe("/proj/wiki/chapters/vol1")
    expect(zhResult[0]?.children?.map((c) => c.name)).toEqual(["ch-001.md"])

    const enResult = filterChapterTreeNodes(nodes, meta, { keyword: "dragon", status: "all" })
    expect(enResult).toHaveLength(1)
    expect(enResult[0]?.path).toBe("/proj/wiki/chapters/vol1")
    expect(enResult[0]?.children).toHaveLength(1)
    expect(enResult[0]?.children?.[0]?.path).toBe("/proj/wiki/chapters/vol1/arc-a")
    expect(enResult[0]?.children?.[0]?.children?.map((c) => c.name)).toEqual(["ch-002.md"])

    const tagResult = filterChapterTreeNodes(nodes, meta, { keyword: "伏笔", status: "all" })
    expect(tagResult).toHaveLength(1)
    expect(tagResult[0]?.path).toBe("/proj/wiki/chapters/vol2")
    expect(tagResult[0]?.children?.map((c) => c.name)).toEqual(["ch-003.md"])
  })

  it("filters by chapter status chips and drops empty or non-matching folders without mutating input", () => {
    const { nodes, meta } = buildSampleTree()
    deepFreeze(nodes)

    const finalOnly = filterChapterTreeNodes(nodes, meta, { keyword: "", status: "final" })
    expect(finalOnly.map((n) => n.path)).toEqual(["/proj/wiki/chapters/vol1"])
    expect(finalOnly[0]?.children?.map((n) => n.name)).toEqual(["ch-001.md"])

    const revisedOnly = filterChapterTreeNodes(nodes, meta, { keyword: "", status: "revised" })
    expect(revisedOnly.map((n) => n.path)).toEqual(["/proj/wiki/chapters/vol1"])
    expect(revisedOnly[0]?.children?.[0]?.path).toBe("/proj/wiki/chapters/vol1/arc-a")
    expect(revisedOnly[0]?.children?.[0]?.children?.map((n) => n.name)).toEqual(["ch-002.md"])

    const draftOnly = filterChapterTreeNodes(nodes, meta, { keyword: "", status: "draft" })
    expect(draftOnly.map((n) => n.path)).toEqual([
      "/proj/wiki/chapters/vol2",
      "/proj/wiki/chapters/epilogue.md",
    ])

    const combined = filterChapterTreeNodes(nodes, meta, { keyword: "雷鸣", status: "final" })
    expect(combined).toEqual([])
  })

  it("#209-14: preserves empty directories and original node references when no filter is active, and marks matched folders when active", () => {
    const { nodes, meta } = buildSampleTree()
    deepFreeze(nodes)

    expect(hasActiveChapterFilter({ keyword: "   ", status: "all" })).toBe(false)
    expect(hasActiveChapterFilter({ keyword: "夜", status: "all" })).toBe(true)
    expect(hasActiveChapterFilter({ keyword: "", status: "draft" })).toBe(true)

    const unfiltered = filterChapterTreeNodes(nodes, meta, { keyword: "   ", status: "all" })
    expect(unfiltered).toBe(nodes)
    expect(unfiltered[0]).toBe(nodes[0])
    expect(isFilteredChapterTree(unfiltered)).toBe(false)
    expect(isAutoExpandedFilteredFolder(unfiltered[0]!)).toBe(false)
    expect(unfiltered.map((n) => n.path)).toEqual([
      "/proj/wiki/chapters/vol1",
      "/proj/wiki/chapters/vol2",
      "/proj/wiki/chapters/vol3-empty",
      "/proj/wiki/chapters/epilogue.md",
    ])
    expect(unfiltered[2]?.children).toEqual([])

    const filtered = filterChapterTreeNodes(nodes, meta, { keyword: "夜雨", status: "all" })
    expect(isFilteredChapterTree(filtered)).toBe(true)
    expect(isAutoExpandedFilteredFolder(filtered[0]!)).toBe(true)
  })

  it("recursively aggregates folder word totals across nested volumes and handles empty/non-md entries", () => {
    const { nodes, meta } = buildSampleTree()
    deepFreeze(nodes)

    const totals = computeFolderWordTotals(nodes, meta)
    expect(totals.get("/proj/wiki/chapters/vol1/arc-a")).toBe(2800)
    expect(totals.get("/proj/wiki/chapters/vol1")).toBe(6000)
    expect(totals.get("/proj/wiki/chapters/vol2")).toBe(1500)
    expect(totals.get("/proj/wiki/chapters/vol3-empty")).toBe(0)
  })

  it("handles Windows paths and invalid/missing word counts safely", () => {
    const winNodes: FileNode[] = [
      {
        name: "Vol1",
        path: "C:\\book\\wiki\\chapters\\Vol1",
        is_dir: true,
        children: [
          { name: "ch1.md", path: "C:\\book\\wiki\\chapters\\Vol1\\ch1.md", is_dir: false },
          { name: "ch2.md", path: "C:\\book\\wiki\\chapters\\Vol1\\ch2.md", is_dir: false },
        ],
      },
    ]
    const winMeta = new Map<string, ChapterTreePageMeta>([
      ["C:/book/wiki/chapters/Vol1/ch1.md", { title: "Ch 1", wordCount: -100 }],
      ["C:/book/wiki/chapters/Vol1/ch2.md", { title: "Ch 2", wordCount: 450.8 }],
    ])

    const totals = computeFolderWordTotals(winNodes, winMeta)
    expect(totals.get("C:/book/wiki/chapters/Vol1")).toBe(450)
  })
})
