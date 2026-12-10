import { beforeEach, describe, expect, it, vi } from "vitest"

const fsMocks = vi.hoisted(() => ({
  listDirectory: vi.fn(),
  readFile: vi.fn(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    listDirectory: fsMocks.listDirectory,
    readFile: fsMocks.readFile,
  }
})

import { lintOpenKbWiki, lintProjectOpenKbWiki, type OpenKbWikiPageInput } from "./openkb-linter"

describe("openkb-linter (Wave 25 branch coverage)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("handles array scalarField, comma/blank listField, empty wikilinks and empty lookup keys", () => {
    const pages: OpenKbWikiPageInput[] = [
      {
        path: "wiki/entities/.md",
        content: "---\ntype: item\ntitle: .md\naliases: '   '\nupdated: 2026-12-01\n---\n[[a]]",
      },
      {
        path: "wiki/entities/a.md",
        content: [
          "---",
          "type: [character]",
          "title: [顾清风]",
          'aliases: "清风, 剑客、风兄"',
          "related: [a, b, c, .md, missing-rel]",
          "updated: 2026-12-01",
          "---",
          "[[ |无效锚点]] [[#section-only]] [[a]] [[.md]] [[剑客]]",
        ].join("\n"),
      },
      {
        path: "wiki/entities/b.md",
        content: [
          "---",
          "type: character",
          "title: 李白",
          "aliases: [风兄]",
          "updated: 2026-12-01",
          "---",
          "[[顾清风]]",
        ].join("\n"),
      },
      {
        path: "wiki/entities/c.md",
        content: "---\ntype: item\ntitle: 青竹剑\nupdated: 2026-12-01\n---\n仅通过 related 入链。",
      },
    ]

    const report = lintOpenKbWiki(pages, {
      today: "2026-12-03",
      inboundSourcePages: [
        { path: "wiki/chapters/c1.md", content: "[[a]] [[missing-in-chapter]]" },
      ],
    })
    expect(report.byDimension.alias_collision).toBe(1)
    expect(report.byDimension.orphan_entry).toBe(0)
  })

  it("validates ISO date edge cases, dead vs is_alive contradiction, future updated and default today", () => {
    const pages: OpenKbWikiPageInput[] = [
      {
        path: "wiki/entities/dead-alive.md",
        content: [
          "---",
          "type: character",
          "title: 矛盾状态",
          "status: dead",
          "is_alive: true",
          "created: not-iso-date",
          "updated: 2099-01-01",
          "---",
          "[[bad-feb]]",
        ].join("\n"),
      },
      {
        path: "wiki/entities/bad-feb.md",
        content: [
          "---",
          "type: character",
          "title: 闰年错误",
          "status: wip",
          "created: 2026-02-30",
          "updated: 2026-13-01",
          "---",
          "[[dead-alive]]",
        ].join("\n"),
      },
    ]

    const report = lintOpenKbWiki(pages)
    expect(report.byDimension.contradictory_metadata).toBe(3)
    expect(report.issues.some((i) => i.message.includes("dead") && i.message.includes("is_alive"))).toBe(
      true,
    )
    expect(report.issues.some((i) => i.message.includes("晚于当前日期"))).toBe(true)
    expect(report.issues.some((i) => i.message.includes("YYYY-MM-DD"))).toBe(true)
  })

  it("handles lintProjectOpenKbWiki ENOENT vs IO error, hidden dirs, nested subdirs, sources and unreadable pages (DEF-W2-068)", async () => {
    fsMocks.listDirectory.mockRejectedValueOnce(new Error("ENOENT: no wiki dir"))
    const emptyReport = await lintProjectOpenKbWiki("E:/MissingWiki")
    expect(emptyReport.scannedPages).toBe(0)
    expect(emptyReport.issueCount).toBe(0)
    expect(emptyReport.unreadablePaths).toEqual([])

    // 非 ENOENT 目录读取错误必须 fail-closed 抛出
    fsMocks.listDirectory.mockRejectedValueOnce(new Error("EACCES: wiki dir denied"))
    await expect(lintProjectOpenKbWiki("E:/DeniedWiki")).rejects.toThrow("EACCES")

    fsMocks.listDirectory.mockResolvedValueOnce([
      {
        name: ".obsidian",
        path: "E:/Book/wiki/.obsidian",
        is_dir: true,
        children: [{ name: "skip.md", path: "E:/Book/wiki/.obsidian/skip.md", is_dir: false }],
      },
      {
        name: "entities",
        path: "E:/Book/wiki/entities",
        is_dir: true,
        children: [
          {
            name: "factions",
            path: "E:/Book/wiki/entities/factions",
            is_dir: true,
            children: [
              { name: "sect.md", path: "E:/Book/wiki/entities/factions/sect.md", is_dir: false },
              { name: "unreadable.md", path: "E:/Book/wiki/entities/factions/unreadable.md", is_dir: false },
              { name: "not-md.txt", path: "E:/Book/wiki/entities/factions/not-md.txt", is_dir: false },
            ],
          },
        ],
      },
      {
        name: "sources",
        path: "E:/Book/wiki/sources",
        is_dir: true,
        children: [{ name: "raw-note.md", path: "E:/Book/wiki/sources/raw-note.md", is_dir: false }],
      },
    ])

    fsMocks.readFile.mockImplementation(async (p: string) => {
      if (p.endsWith("sect.md")) {
        return "---\ntype: faction\ntitle: 青云宗\nupdated: 2026-12-01\n---\n宗门简介，关联 [[unreadable]]"
      }
      if (p.endsWith("raw-note.md")) {
        return "来源摘录提及 [[sect]]"
      }
      if (p.endsWith("unreadable.md")) {
        throw new Error("EACCES")
      }
      return ""
    })

    const nestedReport = await lintProjectOpenKbWiki("E:/Book", { today: "2026-12-03" })
    expect(nestedReport.scannedPages).toBe(1)
    expect(nestedReport.unreadablePaths).toEqual(["wiki/entities/factions/unreadable.md"])
    expect(nestedReport.byDimension.read_error).toBe(1)
    // 指向不可读页的 [[unreadable]] 不得误报 broken_wikilink
    expect(nestedReport.byDimension.broken_wikilink).toBe(0)
    expect(nestedReport.errorCount).toBe(1)
    expect(nestedReport.issueCount).toBe(1)
  })
})
