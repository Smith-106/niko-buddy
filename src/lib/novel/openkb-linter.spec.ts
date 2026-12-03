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

describe("openkb-linter (MOD-17 零向量 5 维设定百科 Linter)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("干净互相链接的设定集返回 0 问题", () => {
    const pages: OpenKbWikiPageInput[] = [
      {
        path: "wiki/entities/lin-yun.md",
        content: "---\ntype: character\ntitle: 林云\naliases: [阿云]\nupdated: 2026-12-01\n---\n持有 [[xuan-tie-sword]]。",
      },
      {
        path: "wiki/entities/xuan-tie-sword.md",
        content: "---\ntype: item\ntitle: 玄铁剑\nupdated: 2026-12-01\n---\n由 [[lin-yun|林云]] 佩带。",
      },
    ]
    const report = lintOpenKbWiki(pages, { today: "2026-12-03" })
    expect(report.scannedPages).toBe(2)
    expect(report.issueCount).toBe(0)
    expect(report.errorCount).toBe(0)
    expect(report.warnCount).toBe(0)
  })

  it("维度 1 & 2: 识别断链 [[wikilink]] 与孤立条目（忽略代码块内假链接）", () => {
    const pages: OpenKbWikiPageInput[] = [
      {
        path: "wiki/index.md",
        content: "# 索引\n- [[lin-yun]]\n",
      },
      {
        path: "wiki/entities/lin-yun.md",
        content: "---\ntype: character\ntitle: 林云\nupdated: 2026-12-01\n---\n前往 [[missing-city]]。\n```md\n[[code-only-ignore]]\n```",
      },
      {
        path: "wiki/entities/orphan-npc.md",
        content: "---\ntype: character\ntitle: 孤立路人\nupdated: 2026-12-01\n---\n没有任何关联链接。",
      },
    ]
    const report = lintOpenKbWiki(pages, { today: "2026-12-03" })
    expect(report.byDimension.broken_wikilink).toBe(1)
    expect(report.byDimension.orphan_entry).toBe(1)
    expect(report.issues.find((i) => i.dimension === "broken_wikilink")?.target).toBe("missing-city")
    expect(report.issues.find((i) => i.dimension === "orphan_entry")?.path).toBe("wiki/entities/orphan-npc.md")
  })

  it("维度 3: 识别缺失 frontmatter 或必需字段 (type/title/updated)", () => {
    const pages: OpenKbWikiPageInput[] = [
      {
        path: "wiki/entities/no-fm.md",
        content: "# 只有标题没有元数据\n[[partial-fm]]",
      },
      {
        path: "wiki/entities/partial-fm.md",
        content: "---\ntype: location\n---\n只有 type 缺 title 和 updated",
      },
    ]
    const report = lintOpenKbWiki(pages, { today: "2026-12-03" })
    expect(report.byDimension.missing_frontmatter).toBe(3)
    expect(report.issues.some((i) => i.path === "wiki/entities/no-fm.md" && i.severity === "error")).toBe(true)
    expect(report.issues.some((i) => i.path === "wiki/entities/partial-fm.md" && i.target === "title")).toBe(true)
    expect(report.issues.some((i) => i.path === "wiki/entities/partial-fm.md" && i.target === "updated")).toBe(true)
  })

  it("维度 4: 识别跨条目名称与别名碰撞", () => {
    const pages: OpenKbWikiPageInput[] = [
      {
        path: "wiki/entities/a.md",
        content: "---\ntype: character\ntitle: 顾长歌\naliases: [剑仙]\nupdated: 2026-12-01\n---\n[[b]]",
      },
      {
        path: "wiki/entities/b.md",
        content: "---\ntype: character\ntitle: 李长安\naliases: [剑仙]\nupdated: 2026-12-01\n---\n[[a]]",
      },
    ]
    const report = lintOpenKbWiki(pages, { today: "2026-12-03" })
    expect(report.byDimension.alias_collision).toBe(1)
    const hit = report.issues.find((i) => i.dimension === "alias_collision")
    expect(hit?.target).toBe("剑仙")
    expect(hit?.relatedPaths).toEqual(["wiki/entities/a.md", "wiki/entities/b.md"])
  })

  it("维度 5: 识别时间线倒置、死亡与存活状态冲突、陈旧草稿与缺少 superseded_by", () => {
    const pages: OpenKbWikiPageInput[] = [
      {
        path: "wiki/entities/contradict.md",
        content: [
          "---",
          "type: character",
          "title: 矛盾人物",
          "status: alive",
          "death_chapter: 10",
          "birth_chapter: 12",
          "valid_from: 8",
          "valid_until: 3",
          "created: 2026-12-10",
          "updated: 2026-12-01",
          "---",
          "[[stale]]",
        ].join("\n"),
      },
      {
        path: "wiki/entities/stale.md",
        content: "---\ntype: concept\ntitle: 陈旧草稿\nstatus: draft\nupdated: 2025-01-01\n---\n[[contradict]]",
      },
      {
        path: "wiki/entities/superseded.md",
        content: "---\ntype: concept\ntitle: 已取代设定\nstatus: superseded\nupdated: 2026-12-01\n---\n[[contradict]]",
      },
    ]
    const report = lintOpenKbWiki(pages, { today: "2026-12-03", staleDays: 180 })
    expect(report.byDimension.contradictory_metadata).toBe(6)
    expect(report.errorCount).toBeGreaterThanOrEqual(3)
  })

  it("lintProjectOpenKbWiki 将章节正文作入链来源，防止正在使用的角色误报孤立", async () => {
    fsMocks.listDirectory.mockResolvedValueOnce([
      {
        name: "entities",
        path: "E:/Book/wiki/entities",
        is_dir: true,
        children: [{ name: "hero.md", path: "E:/Book/wiki/entities/hero.md", is_dir: false }],
      },
      {
        name: "chapters",
        path: "E:/Book/wiki/chapters",
        is_dir: true,
        children: [{ name: "chapter-001.md", path: "E:/Book/wiki/chapters/chapter-001.md", is_dir: false }],
      },
    ])
    fsMocks.readFile.mockImplementation(async (p: string) => {
      if (p.endsWith("hero.md")) return "---\ntype: character\ntitle: 主角\nupdated: 2026-12-01\n---\n人物简介"
      if (p.endsWith("chapter-001.md")) return "正文提及 [[hero]]。"
      return ""
    })

    const report = await lintProjectOpenKbWiki("E:/Book", { today: "2026-12-03" })
    expect(report.scannedPages).toBe(1)
    expect(report.issueCount).toBe(0)
  })
})
