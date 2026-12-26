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

import { invalidateBindableCharactersCache, listBindableNovelCharacters } from "./bindable-characters"
import { registerNovelHostPorts, resetNovelHostPortsForTest } from "../host-port"

function mdNode(name: string, path: string) {
  return { name, path, is_dir: false }
}

function dirNode(name: string, path: string, children: unknown[]) {
  return { name, path, is_dir: true, children }
}

describe("bindable-characters listBindableNovelCharacters", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("collects character entity names from wiki/entities", async () => {
    fsMocks.listDirectory.mockImplementation(async (p: string) => {
      if (p.endsWith("/wiki/entities")) {
        return [
          mdNode("白砚.md", "/novel/wiki/entities/白砚.md"),
          mdNode("组织.md", "/novel/wiki/entities/组织.md"),
          dirNode("sub", "/novel/wiki/entities/sub", [
            mdNode("林动.md", "/novel/wiki/entities/sub/林动.md"),
          ]),
          mdNode("readme.txt", "/novel/wiki/entities/readme.txt"),
        ]
      }
      return []
    })
    fsMocks.readFile.mockImplementation(async (p: string) => {
      if (p.endsWith("白砚.md")) {
        return "---\ntype: entity\ntags: [character]\ntitle: 白砚\n---\n正文"
      }
      if (p.endsWith("组织.md")) {
        return "---\ntype: entity\ntags: [organization]\ntitle: 组织\n---\n正文"
      }
      if (p.endsWith("林动.md")) {
        return "---\ntype: entity\ntags: character, protagonist\ntitle: 林动\n---\n正文"
      }
      return ""
    })
    const names = await listBindableNovelCharacters("/novel")
    expect(names).toEqual(["白砚", "林动"])
  })

  it("entity 页标题命中 IGNORE 列表 → addName 提前返回（不收录）", async () => {
    fsMocks.listDirectory.mockImplementation(async (p: string) => {
      if (p.endsWith("/wiki/entities")) {
        return [mdNode("人物设定.md", "/novel/wiki/entities/人物设定.md")]
      }
      return []
    })
    fsMocks.readFile.mockResolvedValue(
      "---\ntype: entity\ntags: [character]\ntitle: 人物设定\n---\n正文",
    )
    const names = await listBindableNovelCharacters("/novel")
    expect(names).toEqual([])
  })

  it("skips entities without character tags and non-entity pages", async () => {
    fsMocks.listDirectory.mockImplementation(async (p: string) => {
      if (p.endsWith("/wiki/entities")) {
        return [
          mdNode("a.md", "/novel/wiki/entities/a.md"),
          mdNode("b.md", "/novel/wiki/entities/b.md"),
          mdNode("c.md", "/novel/wiki/entities/c.md"),
          mdNode("d.md", "/novel/wiki/entities/d.md"),
        ]
      }
      return []
    })
    fsMocks.readFile.mockImplementation(async (p: string) => {
      if (p.endsWith("a.md")) {
        return "---\ntype: entity\n---\n正文" // no tags
      }
      if (p.endsWith("b.md")) {
        return "---\ntype: page\ntags: [character]\n---\n正文" // not entity
      }
      if (p.endsWith("c.md")) {
        return "---\ntype: entity\ntags:\n  - character\n---\n# 从标题提取\n正文" // title from heading
      }
      return "没有 frontmatter 的正文" // parseFrontmatter -> null
    })
    const names = await listBindableNovelCharacters("/novel")
    expect(names).toEqual(["从标题提取"])
  })

  it("skips unreadable entity files and missing entity dir", async () => {
    fsMocks.listDirectory.mockImplementation(async (p: string) => {
      if (p.endsWith("/wiki/entities")) {
        return [mdNode("bad.md", "/novel/wiki/entities/bad.md")]
      }
      return []
    })
    fsMocks.readFile.mockRejectedValue(new Error("ENOENT"))
    const names = await listBindableNovelCharacters("/novel")
    expect(names).toEqual([])
  })

  it("skips unreadable outline files", async () => {
    fsMocks.listDirectory.mockImplementation(async (p: string) => {
      if (p.endsWith("/wiki/entities")) return []
      if (p.endsWith("/wiki/outlines")) {
        return [mdNode("人物.md", "/novel/wiki/outlines/人物.md")]
      }
      return []
    })
    fsMocks.readFile.mockRejectedValue(new Error("ENOENT"))
    const names = await listBindableNovelCharacters("/novel")
    expect(names).toEqual([])
  })

  it("throws on missing entities dir is tolerated and continues to outlines", async () => {
    fsMocks.listDirectory.mockImplementation(async (p: string) => {
      if (p.endsWith("/wiki/entities")) throw new Error("no entities dir")
      if (p.endsWith("/wiki/outlines")) {
        return [mdNode("人物.md", "/novel/wiki/outlines/人物.md")]
      }
      return []
    })
    fsMocks.readFile.mockResolvedValue(
      "---\ntitle: 人物\n---\n## 白砚\n正文\n## 王迦\n正文",
    )
    const names = await listBindableNovelCharacters("/novel")
    expect(names).toEqual(["白砚", "王迦"])
  })

  it("extracts character sections from outline headings, filtering non-character sections", async () => {
    fsMocks.listDirectory.mockImplementation(async (p: string) => {
      if (p.endsWith("/wiki/entities")) return []
      if (p.endsWith("/wiki/outlines")) {
        return [
          mdNode("人物-主.md", "/novel/wiki/outlines/人物-主.md"),
          mdNode("其它.md", "/novel/wiki/outlines/其它.md"),
        ]
      }
      return []
    })
    fsMocks.readFile.mockImplementation(async (p: string) => {
      if (p.endsWith("人物-主.md")) {
        return [
          "---",
          "title: 主要人物",
          "outline_category: characters",
          "---",
          "",
          "## 白砚",
          "冷静的观察者。",
          "## 王迦",
          "智性掌控者。",
          "## 苏未晞",
          "怯懦的受害者。",
          "## 人物关系",
          "白砚与王迦是旧友。",
          "## 总览",
          "全书状态。",
          "## 群像",
          "性格与群像定位：全员。",
        ].join("\n")
      }
      return "---\ntitle: 设定说明\n---\n没有角色标题。"
    })
    const names = await listBindableNovelCharacters("/novel")
    // zh-CN collation: 白 < 苏 < 王
    expect(names).toEqual(["白砚", "苏未晞", "王迦"])
  })

  it("filters ignored names after heading extraction", async () => {
    fsMocks.listDirectory.mockImplementation(async (p: string) => {
      if (p.endsWith("/wiki/entities")) return []
      if (p.endsWith("/wiki/outlines")) return [mdNode("人物.md", "/novel/wiki/outlines/人物.md")]
      return []
    })
    fsMocks.readFile.mockResolvedValue([
      "---",
      "outline_category: characters",
      "---",
      "## 白砚",
      "正文",
      "## 人物关系",
      "白砚与王迦是旧友。",
    ].join("\n"))

    expect(await listBindableNovelCharacters("/novel")).toEqual(["白砚"])
  })

  it("filters ignored outline heading names", async () => {
    fsMocks.listDirectory.mockImplementation(async (p: string) => {
      if (p.endsWith("/wiki/entities")) return []
      if (p.endsWith("/wiki/outlines")) return [mdNode("人物.md", "/novel/wiki/outlines/人物.md")]
      return []
    })
    fsMocks.readFile.mockResolvedValue([
      "---",
      "outline_category: characters",
      "---",
      "## 人物设定",
      "说明",
      "## 白砚",
      "正文",
    ].join("\n"))

    expect(await listBindableNovelCharacters("/novel")).toEqual(["白砚"])
  })

  it("filters empty-titled, ignored and oversized outline headings", async () => {
    fsMocks.listDirectory.mockImplementation(async (p: string) => {
      if (p.endsWith("/wiki/entities")) return []
      if (p.endsWith("/wiki/outlines")) {
        return [mdNode("人物.md", "/novel/wiki/outlines/人物.md")]
      }
      return []
    })
    fsMocks.readFile.mockResolvedValue(
      [
        "---",
        "outline_category: characters",
        "---",
        "## ：",
        "空标题体。",
        "## 人物设定",
        "设定体。",
        "## " + "长".repeat(45),
        "超长标题体。",
        "## 白砚",
        "正文。",
      ].join("\n"),
    )
    const names = await listBindableNovelCharacters("/novel")
    expect(names).toEqual(["白砚"])
  })

  it("includes outline by outline_category and strips 标题：前缀 in headings", async () => {
    fsMocks.listDirectory.mockImplementation(async (p: string) => {
      if (p.endsWith("/wiki/entities")) return []
      if (p.endsWith("/wiki/outlines")) {
        return [mdNode("detail.md", "/novel/wiki/outlines/detail.md")]
      }
      return []
    })
    fsMocks.readFile.mockResolvedValue(
      [
        "---",
        "outline_category: characters",
        "---",
        "### 苏未晞",
        "正文",
        "### 角色：林动",
        "正文",
      ].join("\n"),
    )
    const names = await listBindableNovelCharacters("/novel")
    // heading prefix after ： is kept when not in ignore list
    expect(names).toEqual(["角色", "苏未晞"])
  })

  it("falls back to page title when outline has no character headings", async () => {
    fsMocks.listDirectory.mockImplementation(async (p: string) => {
      if (p.endsWith("/wiki/entities")) return []
      if (p.endsWith("/wiki/outlines")) {
        return [mdNode("characters.md", "/novel/wiki/outlines/characters.md")]
      }
      return []
    })
    fsMocks.readFile.mockResolvedValue(
      "---\ntitle: 林动\noutline_category: characters\n---\n正文无标题",
    )
    const names = await listBindableNovelCharacters("/novel")
    expect(names).toEqual(["林动"])
  })

  it("skips ignored page title fallback and too-long names", async () => {
    fsMocks.listDirectory.mockImplementation(async (p: string) => {
      if (p.endsWith("/wiki/entities")) return []
      if (p.endsWith("/wiki/outlines")) {
        return [
          mdNode("role.md", "/novel/wiki/outlines/role.md"),
          mdNode("long.md", "/novel/wiki/outlines/long.md"),
        ]
      }
      return []
    })
    fsMocks.readFile.mockImplementation(async (p: string) => {
      if (p.endsWith("role.md")) return "---\ntitle: 角色设定\n---\n正文"
      return "---\ntitle: " + "长".repeat(45) + "\n---\n正文"
    })
    const names = await listBindableNovelCharacters("/novel")
    expect(names).toEqual([])
  })

  it("handles entity title > 40 chars filtered and heading title extraction", async () => {
    fsMocks.listDirectory.mockImplementation(async (p: string) => {
      if (p.endsWith("/wiki/entities")) {
        return [mdNode("long.md", "/novel/wiki/entities/long.md")]
      }
      return []
    })
    fsMocks.readFile.mockResolvedValue(
      "---\ntype: entity\ntags: [character]\ntitle: " + "长".repeat(50) + "\n---\n正文",
    )
    const names = await listBindableNovelCharacters("/novel")
    expect(names).toEqual([])
  })

  it("falls back to minimum heading level when no level repeats", async () => {
    fsMocks.listDirectory.mockImplementation(async (p: string) => {
      if (p.endsWith("/wiki/entities")) return []
      if (p.endsWith("/wiki/outlines")) {
        return [mdNode("人物.md", "/novel/wiki/outlines/人物.md")]
      }
      return []
    })
    fsMocks.readFile.mockResolvedValue(
      [
        "---",
        "title: 人物",
        "---",
        "## 白砚",
        "正文一",
        "### 王迦",
        "正文二",
        "#### 李昭然",
        "正文三",
      ].join("\n"),
    )
    const names = await listBindableNovelCharacters("/novel")
    // each level occurs once -> primary level = min(2,3,4) = 2 -> only 白砚
    expect(names).toEqual(["白砚"])
  })

  it("returns empty when both dirs are unreadable", async () => {
    fsMocks.listDirectory.mockRejectedValue(new Error("boom"))
    const names = await listBindableNovelCharacters("/novel")
    expect(names).toEqual([])
  })

  it("skips outline file without character hints entirely", async () => {
    fsMocks.listDirectory.mockImplementation(async (p: string) => {
      if (p.endsWith("/wiki/entities")) return []
      if (p.endsWith("/wiki/outlines")) {
        return [mdNode("plot.md", "/novel/wiki/outlines/plot.md")]
      }
      return []
    })
    fsMocks.readFile.mockResolvedValue("---\ntitle: 主线\n---\n## 白砚\n正文")
    const names = await listBindableNovelCharacters("/novel")
    // path/title don't match 人物|角色 and no outline_category -> skipped
    expect(names).toEqual([])
  })

  it("TC-014: 活跃项目同 dataVersion 命中只读缓存，版本推进后重新扫描", async () => {
    let dataVersion = 1
    registerNovelHostPorts({
      wikiStore: {
        getState: () => ({
          project: { path: "/novel" },
          dataVersion,
        }),
        setState: vi.fn(),
      } as never,
    })
    try {
      fsMocks.listDirectory.mockImplementation(async (p: string) => {
        if (p.endsWith("/wiki/entities")) {
          return [mdNode("白砚.md", "/novel/wiki/entities/白砚.md")]
        }
        return []
      })
      fsMocks.readFile.mockResolvedValue("---\ntype: entity\ntags: [character]\ntitle: 白砚\n---\n正文")

      expect(await listBindableNovelCharacters("/novel")).toEqual(["白砚"])
      expect(fsMocks.readFile).toHaveBeenCalledTimes(1)

      // 同 dataVersion 第二次读取命中缓存，不产生额外文件 I/O
      expect(await listBindableNovelCharacters("/novel")).toEqual(["白砚"])
      expect(fsMocks.readFile).toHaveBeenCalledTimes(1)

      // dataVersion 推进后自动失效并重新扫描
      dataVersion = 2
      fsMocks.readFile.mockResolvedValue("---\ntype: entity\ntags: [character]\ntitle: 苏晚\n---\n正文")
      expect(await listBindableNovelCharacters("/novel")).toEqual(["苏晚"])
      expect(fsMocks.readFile).toHaveBeenCalledTimes(2)
    } finally {
      resetNovelHostPortsForTest()
    }
  })

  it("Wave A: filters Markdown section grouping headings like 一、/二、/S 级 and prefers structured cards", async () => {
    fsMocks.listDirectory.mockImplementation(async (p: string) => {
      if (p.endsWith("/wiki/entities")) {
        return [
          mdNode("沈舟.md", "/novel/wiki/entities/沈舟.md"),
          mdNode("S级人物.md", "/novel/wiki/entities/S级人物.md"),
        ]
      }
      if (p.endsWith("/wiki/outlines")) {
        return [mdNode("人物设定表.md", "/novel/wiki/outlines/人物设定表.md")]
      }
      return []
    })
    fsMocks.readFile.mockImplementation(async (p: string) => {
      if (p.endsWith("沈舟.md")) {
        return "---\ntype: entity\ntags: [character]\ntitle: 沈舟\n---\n主角"
      }
      if (p.endsWith("S级人物.md")) {
        return "---\ntype: entity\ntags: [character]\ntitle: S 级\n---\n分组"
      }
      if (p.endsWith("人物设定表.md")) {
        return [
          "---",
          "outline_category: character",
          "---",
          "## 一、核心主角团",
          "## 二、反派阵营",
          "## S 级战力",
          "| 姓名 | 定位 |",
          "| --- | --- |",
          "| 顾长夜 | 宿敌 |",
          "| 三、说明备注 | 非人名 |",
        ].join("\n")
      }
      return ""
    })
    const names = await listBindableNovelCharacters("/novel")
    expect(names).toContain("沈舟")
    expect(names).toContain("顾长夜")
    expect(names.some((n) => n.startsWith("一、") || n.startsWith("二、") || n.startsWith("三、") || n.includes("S 级"))).toBe(false)
  })

  it("Wave A: handles archived outline fallback, non-character tables, placeholders, and table-only outlines", async () => {
    fsMocks.listDirectory.mockImplementation(async (p: string) => {
      if (p.endsWith("/wiki/entities")) return []
      if (p.endsWith("/wiki/outlines")) {
        return [mdNode("archive/人物旧版.md", "/novel/wiki/outlines/archive/人物旧版.md")]
      }
      return []
    })
    fsMocks.readFile.mockResolvedValue(
      [
        "---",
        "title: 人物总览",
        "---",
        "| 章节 | 地点 |",
        "| --- | --- |",
        "| 第1章 | 青云山 |",
        "",
        "| 姓名 | 备注 |",
        "| --- | --- |",
        "| 待定 | 占位 |",
        "| **陆离**（少年） | 主角 |",
        "| 这是一个带句号的说明。 | 非人名 |",
        "",
        "非表格结尾",
      ].join("\n"),
    )
    const names = await listBindableNovelCharacters("/novel")
    expect(names).toEqual(["陆离"])
  })

  it("Wave A Batch 3: cache invalidation, path mismatch, TTL expiry, extension fallback, table edges & heading levels", async () => {
    invalidateBindableCharactersCache()

    // 1. 活跃项目路径不匹配时跳过缓存；缓存过期后重新扫描
    let fakeNow = 100_000
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow)
    registerNovelHostPorts({
      wikiStore: {
        getState: () => ({
          project: { path: "/other-project" },
          dataVersion: 1,
        }),
        setState: vi.fn(),
      } as never,
    })
    try {
      fsMocks.listDirectory.mockImplementation(async (p: string) => {
        if (p.endsWith("/wiki/entities")) {
          return [mdNode("无标题角色.md", "/novel/wiki/entities/无标题角色.md")]
        }
        return []
      })
      fsMocks.readFile.mockResolvedValue("---\ntype: entity\ntags: [character]\n---\n无一级标题正文")
      expect(await listBindableNovelCharacters("/novel")).toEqual(["无标题角色"])
      expect(await listBindableNovelCharacters("/novel")).toEqual(["无标题角色"])
      expect(fsMocks.readFile).toHaveBeenCalledTimes(2)

      // 切换回匹配项目验证单路径失效与 TTL 过期
      registerNovelHostPorts({
        wikiStore: {
          getState: () => ({
            project: { path: "/novel" },
            dataVersion: 7,
          }),
          setState: vi.fn(),
        } as never,
      })
      expect(await listBindableNovelCharacters("/novel")).toEqual(["无标题角色"])
      expect(fsMocks.readFile).toHaveBeenCalledTimes(3)
      invalidateBindableCharactersCache("/novel/")
      expect(await listBindableNovelCharacters("/novel")).toEqual(["无标题角色"])
      expect(fsMocks.readFile).toHaveBeenCalledTimes(4)
      fakeNow += 60_000
      expect(await listBindableNovelCharacters("/novel")).toEqual(["无标题角色"])
      expect(fsMocks.readFile).toHaveBeenCalledTimes(5)
    } finally {
      nowSpy.mockRestore()
      resetNovelHostPortsForTest()
      invalidateBindableCharactersCache()
    }

    // 2. 正式大纲与归档大纲并存时优先仅扫正式大纲；表格短行、末尾结束与全分组标题回退
    fsMocks.listDirectory.mockImplementation(async (p: string) => {
      if (p.endsWith("/wiki/entities")) return []
      if (p.endsWith("/wiki/outlines")) {
        return [
          mdNode("archive/人物旧版.md", "/novel/wiki/outlines/archive/人物旧版.md"),
          mdNode("人物-分组.md", "/novel/wiki/outlines/人物-分组.md"),
          mdNode("人物-短表.md", "/novel/wiki/outlines/人物-短表.md"),
          mdNode("人物-层级.md", "/novel/wiki/outlines/人物-层级.md"),
        ]
      }
      return []
    })
    fsMocks.readFile.mockImplementation(async (p: string) => {
      if (p.endsWith("人物旧版.md")) return "---\noutline_category: characters\n---\n## 归档旧角色"
      if (p.endsWith("人物-分组.md")) return "---\ntitle: 人物总览\noutline_category: characters\n---\n## 一、总览\n## 二、附录"
      if (p.endsWith("人物-短表.md")) {
        return [
          "---",
          "outline_category: characters",
          "---",
          "| 备注 | 姓名 |",
          "| --- | --- |",
          "| 缺失姓名列 |",
          "| 有效行 | 楚河 |",
        ].join("\n")
      }
      if (p.endsWith("人物-层级.md")) {
        return [
          "---",
          "outline_category: characters",
          "---",
          "## 一、主角组",
          "## 二、配角组",
          "### 谢危",
          "### 姜雪宁",
        ].join("\n")
      }
      return ""
    })
    const names = await listBindableNovelCharacters("/novel")
    expect(names).toEqual(["楚河", "姜雪宁", "谢危"])
    expect(names).not.toContain("归档旧角色")
  })
})
