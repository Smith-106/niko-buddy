/** C4 冒烟 + K-2 实体子目录/章节目录命中覆盖：src/lib/novel/context/vector-search-core.ts */
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { EmbeddingConfig } from "@/stores/wiki-store"
import { ENTITY_SUBDIRS } from "../canon/entity-subdir-resolver"

const mocks = vi.hoisted(() => ({
  readFile: vi.fn(),
  listDirectory: vi.fn(),
  searchByEmbedding: vi.fn(),
  fetchEmbedding: vi.fn(),
  fetchEmbeddingsBatch: vi.fn(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: (...args: unknown[]) => mocks.readFile(...args),
    listDirectory: (...args: unknown[]) => mocks.listDirectory(...args),
  }
})

vi.mock("@/lib/embedding", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/embedding")>()
  return {
    ...actual,
    searchByEmbedding: (...args: unknown[]) => mocks.searchByEmbedding(...args),
    fetchEmbedding: (...args: unknown[]) => mocks.fetchEmbedding(...args),
    fetchEmbeddingsBatch: (...args: unknown[]) => mocks.fetchEmbeddingsBatch(...args),
  }
})

import {
  VECTOR_WIKI_DIRS,
  extractTitle,
  resolveCanonCandidateEmbeddingsBatch,
  runVectorSearchShared,
} from "./vector-search-core"

const PP = "/proj"
const embOn: EmbeddingConfig = {
  enabled: true,
  endpoint: "http://127.0.0.1:1",
  apiKey: "k",
  model: "m",
}

describe("vector-search-core.ts smoke", () => {
  it("exports VECTOR_WIKI_DIRS with 14 dirs keeping entities first and memory + outlines included", () => {
    expect(VECTOR_WIKI_DIRS).toHaveLength(14)
    expect(VECTOR_WIKI_DIRS[0]).toBe("entities")
    for (const sub of ENTITY_SUBDIRS) {
      expect(VECTOR_WIKI_DIRS).toContain(`entities/${sub}`)
    }
    expect(VECTOR_WIKI_DIRS).toContain("chapters")
    expect(VECTOR_WIKI_DIRS).toContain("memory")
    expect(VECTOR_WIKI_DIRS).toContain("outlines")
  })
  it("exports extractTitle", () => {
    expect(extractTitle).toBeDefined()
  })
  it("exports runVectorSearchShared", () => {
    expect(runVectorSearchShared).toBeDefined()
  })
})

describe("K-2 runVectorSearchShared 实体子目录与 chapters 命中", () => {
  beforeEach(() => {
    mocks.readFile.mockReset()
    mocks.listDirectory.mockReset()
    mocks.listDirectory.mockResolvedValue([])
    mocks.searchByEmbedding.mockReset()
  })

  it.each([
    ...ENTITY_SUBDIRS.map((sub) => `entities/${sub}`),
    "chapters",
    "memory",
  ])("可从 wiki/%s 命中对应页面", async (dir) => {
    const targetPath = `${PP}/wiki/${dir}/doc-1.md`
    mocks.searchByEmbedding.mockResolvedValue([{ id: "doc-1", score: 0.91 }])
    mocks.readFile.mockImplementation(async (p: unknown) => {
      if (String(p) === targetPath) return `# 命中 ${dir}\n正文内容`
      throw new Error("ENOENT")
    })

    const hits = await runVectorSearchShared({ pp: PP, query: "q", limit: 3, embCfg: embOn })
    expect(hits).toHaveLength(1)
    expect(hits[0]?.path).toBe(targetPath)
    expect(hits[0]?.title).toBe(`命中 ${dir}`)
  })

  it("R2-M02: 仅纯数字遗留 page_id (/^\\d{3,}$/) 额外兼容探测 wiki/chapters/chapter-${safeId}.md", async () => {
    const targetPath = `${PP}/wiki/chapters/chapter-003.md`
    mocks.searchByEmbedding.mockResolvedValue([{ id: "003", score: 0.89 }])
    mocks.readFile.mockImplementation(async (p: unknown) => {
      if (String(p) === targetPath) return "# 第三章\n正文"
      throw new Error("ENOENT")
    })

    const hits = await runVectorSearchShared({ pp: PP, query: "q", limit: 1, embCfg: embOn })
    expect(hits).toHaveLength(1)
    expect(hits[0]?.path).toBe(targetPath)
    expect(hits[0]?.title).toBe("第三章")

    // 非纯数字 id（如 "chapter-003" 或 "12"）绝不额外探测 chapter-<id>.md
    mocks.readFile.mockClear()
    mocks.searchByEmbedding.mockResolvedValue([{ id: "chapter-003", score: 0.89 }])
    mocks.readFile.mockRejectedValue(new Error("ENOENT"))
    await runVectorSearchShared({ pp: PP, query: "q", limit: 1, embCfg: embOn })
    const probed = mocks.readFile.mock.calls.map((c) => String(c[0]))
    expect(probed.some((p) => p.includes("chapter-chapter-003.md"))).toBe(false)
  })

  it("entities 顶层仍优先于实体子目录与 chapters", async () => {
    mocks.searchByEmbedding.mockResolvedValue([{ id: "same", score: 0.9 }])
    mocks.readFile.mockImplementation(async (p: unknown) => {
      const key = String(p)
      if (key === `${PP}/wiki/entities/same.md`) return "# 顶层实体\n正文"
      if (key === `${PP}/wiki/entities/characters/same.md`) return "# 子目录角色\n正文"
      if (key === `${PP}/wiki/chapters/same.md`) return "# 章节\n正文"
      throw new Error("ENOENT")
    })

    const hits = await runVectorSearchShared({ pp: PP, query: "q", limit: 1, embCfg: embOn })
    expect(hits).toHaveLength(1)
    expect(hits[0]?.path).toBe(`${PP}/wiki/entities/same.md`)
    expect(hits[0]?.title).toBe("顶层实体")
  })

  it("R3-M06: 卷子目录 wiki/chapters/vol-1/chapter-003.md 通过 chapter-003 与纯数字 003 均可命中", async () => {
    const volPath = `${PP}/wiki/chapters/vol-1/chapter-003.md`
    mocks.listDirectory.mockImplementation(async (dir: unknown) => {
      if (String(dir) === `${PP}/wiki/chapters`) {
        return [
          {
            name: "vol-1",
            path: `${PP}/wiki/chapters/vol-1`,
            is_dir: true,
            children: [{ name: "chapter-003.md", path: volPath, is_dir: false }],
          },
        ]
      }
      return []
    })
    mocks.readFile.mockImplementation(async (p: unknown) => {
      if (String(p) === volPath) return "# 第三章 卷子目录\n正文"
      throw new Error("ENOENT")
    })

    mocks.searchByEmbedding.mockResolvedValue([{ id: "chapter-003", score: 0.92 }])
    const byStem = await runVectorSearchShared({ pp: PP, query: "q", limit: 2, embCfg: embOn })
    expect(byStem).toHaveLength(1)
    expect(byStem[0]?.path).toBe(volPath)
    expect(byStem[0]?.title).toBe("第三章 卷子目录")

    mocks.searchByEmbedding.mockResolvedValue([{ id: "003", score: 0.9 }])
    const byLegacyNum = await runVectorSearchShared({ pp: PP, query: "q", limit: 2, embCfg: embOn })
    expect(byLegacyNum).toHaveLength(1)
    expect(byLegacyNum[0]?.path).toBe(volPath)
  })

  it("R3-M06: 严格过滤草稿文件（.draft.md / -去AI味稿.md），绝不作为向量命中返回", async () => {
    const draftPath = `${PP}/wiki/chapters/chapter-003.draft.md`
    const antiAiPath = `${PP}/wiki/chapters/vol-1/chapter-003-去AI味稿.md`
    mocks.listDirectory.mockResolvedValue([
      { name: "chapter-003.draft.md", path: draftPath, is_dir: false },
      {
        name: "vol-1",
        path: `${PP}/wiki/chapters/vol-1`,
        is_dir: true,
        children: [{ name: "chapter-003-去AI味稿.md", path: antiAiPath, is_dir: false }],
      },
    ])
    mocks.readFile.mockImplementation(async (p: unknown) => {
      if (String(p) === draftPath || String(p) === antiAiPath) return "# 草稿\n正文"
      throw new Error("ENOENT")
    })
    mocks.searchByEmbedding.mockResolvedValue([
      { id: "chapter-003.draft", score: 0.95 },
      { id: "chapter-003-去AI味稿", score: 0.94 },
    ])

    const hits = await runVectorSearchShared({ pp: PP, query: "q", limit: 5, embCfg: embOn })
    expect(hits).toEqual([])
  })

  it("W4-a-4: wiki 索引非空时每条命中仅 O(1) 次 readFile，且重复 id 共享 probeCache", async () => {
    const charPath = `${PP}/wiki/entities/characters/hero.md`
    const chPath = `${PP}/wiki/chapters/chapter-007.md`
    mocks.listDirectory.mockResolvedValue([
      {
        name: "entities",
        path: `${PP}/wiki/entities`,
        is_dir: true,
        children: [
          {
            name: "characters",
            path: `${PP}/wiki/entities/characters`,
            is_dir: true,
            children: [{ name: "hero.md", path: charPath, is_dir: false }],
          },
        ],
      },
      {
        name: "chapters",
        path: `${PP}/wiki/chapters`,
        is_dir: true,
        children: [{ name: "chapter-007.md", path: chPath, is_dir: false }],
      },
    ])
    mocks.readFile.mockImplementation(async (p: unknown) => {
      if (String(p) === charPath) return "# 主角\n设定正文"
      if (String(p) === chPath) return "# 第七章\n章节正文"
      throw new Error("ENOENT")
    })
    mocks.searchByEmbedding.mockResolvedValue([
      { id: "hero", score: 0.95 },
      { id: "007", score: 0.9 },
      { id: "hero", score: 0.85 },
      { id: "missing-ghost-id", score: 0.8 },
    ])

    const hits = await runVectorSearchShared({ pp: PP, query: "q", limit: 10, embCfg: embOn })
    expect(hits).toHaveLength(3)
    expect(hits.map((h) => h.path)).toEqual([charPath, chPath, charPath])
    // listDirectory(${PP}/wiki) 只调用 1 次；readFile 仅 2 次（hero 与 chapter-007 各 1 次，重复 hero 与缺失 id 均无额外 readFile）
    expect(mocks.listDirectory).toHaveBeenCalledTimes(1)
    expect(mocks.readFile).toHaveBeenCalledTimes(2)
  })

  it("W4-a-4: listDirectory 抛出异常时安全降级回既有并发探测", async () => {
    const targetPath = `${PP}/wiki/entities/item-1.md`
    mocks.listDirectory.mockRejectedValue(new Error("FS timeout"))
    mocks.readFile.mockImplementation(async (p: unknown) => {
      if (String(p) === targetPath) return "# 宝物\n描述"
      throw new Error("ENOENT")
    })
    mocks.searchByEmbedding.mockResolvedValue([{ id: "item-1", score: 0.88 }])

    const hits = await runVectorSearchShared({ pp: PP, query: "q", limit: 3, embCfg: embOn })
    expect(hits).toHaveLength(1)
    expect(hits[0]?.path).toBe(targetPath)
    expect(hits[0]?.title).toBe("宝物")
  })
})

describe("extractTitle 与 runVectorSearchShared 边界分支补齐", () => {
  beforeEach(() => {
    mocks.readFile.mockReset()
    mocks.listDirectory.mockReset()
    mocks.listDirectory.mockResolvedValue([])
    mocks.searchByEmbedding.mockReset()
  })

  it("extractTitle 支持 H1、frontmatter title 回退与 fallback", () => {
    expect(extractTitle("#   大标题   \n正文", "fb")).toBe("大标题")
    expect(extractTitle("---\ntitle: \"  前置标题  \"\n---\n无 H1 正文", "fb")).toBe("前置标题")
    expect(extractTitle("---\ntitle: \"   \"\n---\n无标题", "fallback-id")).toBe("fallback-id")
    expect(extractTitle("纯正文", "fallback-id")).toBe("fallback-id")
  })

  it("覆盖 offlineMode、embedding 配置关闭及空向量结果早退", async () => {
    expect(
      await runVectorSearchShared({ pp: PP, query: "q", limit: 2, embCfg: embOn, offlineMode: true }),
    ).toEqual([])
    expect(mocks.searchByEmbedding).not.toHaveBeenCalled()

    expect(
      await runVectorSearchShared({
        pp: PP,
        query: "q",
        limit: 2,
        embCfg: { ...embOn, enabled: false },
      }),
    ).toEqual([])

    expect(
      await runVectorSearchShared({
        pp: PP,
        query: "q",
        limit: 2,
        embCfg: { ...embOn, model: "" },
      }),
    ).toEqual([])

    mocks.searchByEmbedding.mockResolvedValue([])
    expect(
      await runVectorSearchShared({ pp: PP, query: "q", limit: 2, embCfg: embOn, offlineMode: false }),
    ).toEqual([])
    expect(mocks.searchByEmbedding).toHaveBeenCalledWith(PP, "q", embOn, 10, { offlineMode: false })
  })

  it("buildWikiStemIndex 覆盖根目录、重复目录rank、非法前缀/空stem、chapters子目录与索引readFile失败", async () => {
    mocks.listDirectory.mockResolvedValue([
      { name: ".md", path: `${PP}/wiki/.md`, is_dir: false },
      { name: "outside.md", path: "/other/outside.md", is_dir: false },
      { name: "root-only.md", path: `${PP}/wiki/root-only.md`, is_dir: false },
      { name: "shared.md", path: `${PP}/wiki/shared.md`, is_dir: false },
      { name: "other-nested", path: `${PP}/wiki/custom/nested/ignored.md`, is_dir: false },
      {
        name: "concepts",
        path: `${PP}/wiki/concepts`,
        is_dir: true,
        children: [{ name: "shared.md", path: `${PP}/wiki/concepts/shared.md`, is_dir: false }],
      },
      {
        name: "entities",
        path: `${PP}/wiki/entities`,
        is_dir: true,
        children: [{ name: "shared.md", path: `${PP}/wiki/entities/shared.md`, is_dir: false }],
      },
      {
        name: "chapters",
        path: `${PP}/wiki/chapters`,
        is_dir: true,
        children: [
          { name: "prologue.md", path: `${PP}/wiki/chapters/prologue.md`, is_dir: false },
          {
            name: "vol-2",
            path: `${PP}/wiki/chapters/vol-2`,
            is_dir: true,
            children: [
              { name: "chapter-012.md", path: `${PP}/wiki/chapters/vol-2/chapter-012.md`, is_dir: false },
              { name: "interlude.md", path: `${PP}/wiki/chapters/vol-2/interlude.md`, is_dir: false },
            ],
          },
        ],
      },
    ])
    mocks.readFile.mockImplementation(async (p: unknown) => {
      const k = String(p)
      if (k === `${PP}/wiki/root-only.md`) return "# 根文件\n内容"
      if (k === `${PP}/wiki/entities/shared.md`) return "# 实体同名\n内容"
      if (k === `${PP}/wiki/chapters/prologue.md`) return "# 序章\n内容"
      if (k === `${PP}/wiki/chapters/vol-2/chapter-012.md`) return "# 第12章\n内容"
      if (k === `${PP}/wiki/chapters/vol-2/interlude.md`) return "# 幕间\n内容"
      throw new Error("ENOENT")
    })
    mocks.searchByEmbedding.mockResolvedValue([
      { id: "root-only", score: 0.9 },
      { id: "shared", score: 0.89 },
      { id: "prologue", score: 0.88 },
      { id: "012", score: 0.87 },
      { id: "interlude", score: 0.86 },
      { id: "outside", score: 0.85 },
      { id: "ignored", score: 0.84 },
    ])

    const hits = await runVectorSearchShared({
      pp: PP,
      query: "q",
      limit: 10,
      embCfg: embOn,
      dirs: ["entities", "entities", "concepts", "chapters"],
    })
    expect(hits.map((h) => h.path)).toEqual([
      `${PP}/wiki/root-only.md`,
      `${PP}/wiki/entities/shared.md`,
      `${PP}/wiki/chapters/prologue.md`,
      `${PP}/wiki/chapters/vol-2/chapter-012.md`,
      `${PP}/wiki/chapters/vol-2/interlude.md`,
    ])

    // 索引命中但 readFile 失败时返回空
    mocks.readFile.mockRejectedValue(new Error("read fail"))
    mocks.searchByEmbedding.mockResolvedValue([{ id: "root-only", score: 0.9 }])
    expect(await runVectorSearchShared({ pp: PP, query: "q", limit: 2, embCfg: embOn })).toEqual([])
  })

  it("buildWikiStemIndex 兼容 Windows 反斜杠项目根路径", async () => {
    const winPp = "C:\\proj\\"
    const winFile = "C:\\proj\\wiki\\entities\\win.md"
    mocks.listDirectory.mockResolvedValue([
      { name: "win.md", path: winFile, is_dir: false },
    ])
    mocks.readFile.mockImplementation(async (p: unknown) => {
      if (String(p) === winFile) return "# Win条目\n内容"
      throw new Error("ENOENT")
    })
    mocks.searchByEmbedding.mockResolvedValue([{ id: "win", score: 0.9 }])

    const hits = await runVectorSearchShared({ pp: winPp, query: "q", limit: 2, embCfg: embOn })
    expect(hits.map((h) => h.path)).toEqual([winFile])
  })

  it("无索引回退分支：chapters 重复 stem/草稿过滤、抛错降级、2位数字不匹配与嵌套 readFile 失败", async () => {
    mocks.listDirectory.mockImplementation(async (dir: unknown) => {
      if (String(dir) === `${PP}/wiki/chapters`) {
        return [
          { name: "chapter-005.draft.md", path: `${PP}/wiki/chapters/chapter-005.draft.md`, is_dir: false },
          { name: "chapter-005.md", path: `${PP}/wiki/chapters/vol-1/chapter-005.md`, is_dir: false },
          { name: "chapter-005.md", path: `${PP}/wiki/chapters/vol-2/chapter-005.md`, is_dir: false },
        ]
      }
      return []
    })
    mocks.readFile.mockRejectedValue(new Error("ENOENT"))
    mocks.searchByEmbedding.mockResolvedValue([{ id: "05", score: 0.9 }, { id: "005", score: 0.8 }])
    expect(await runVectorSearchShared({ pp: PP, query: "q", limit: 5, embCfg: embOn })).toEqual([])

    // chapters listDirectory 抛错时安全返回 []
    mocks.listDirectory.mockImplementation(async (dir: unknown) => {
      if (String(dir) === `${PP}/wiki/chapters`) throw new Error("no chapters")
      return []
    })
    mocks.searchByEmbedding.mockResolvedValue([{ id: "009", score: 0.9 }])
    expect(await runVectorSearchShared({ pp: PP, query: "q", limit: 2, embCfg: embOn })).toEqual([])
  })

  it("perItemGuard(true/false)、草稿id过滤、selectCandidates 与 300字 snippet 折叠", async () => {
    const longLine = `${"甲".repeat(160)}\n${"乙".repeat(160)}`
    mocks.readFile.mockImplementation(async (p: unknown) => {
      if (String(p) === `${PP}/wiki/entities/ok.md`) return longLine
      throw new Error("ENOENT")
    })
    mocks.searchByEmbedding.mockResolvedValue([
      { id: "drop.draft", score: 0.99 },
      { id: "boom", score: 0.95 },
      { id: "ok", score: 0.9 },
    ])

    // perItemGuard=false: sanitize 抛错导致整批返回 []
    const failedAll = await runVectorSearchShared({
      pp: PP,
      query: "q",
      limit: 5,
      embCfg: embOn,
      selectCandidates: (res) => res.slice(1),
      sanitize: (id) => {
        if (id === "boom") throw new Error("bad id")
        return id
      },
    })
    expect(failedAll).toEqual([])

    // perItemGuard=true: 单条抛错与 draft.md 被跳过，保留 ok 且 snippet 折叠换行并截断至 300 字
    const guarded = await runVectorSearchShared({
      pp: PP,
      query: "q",
      limit: 5,
      embCfg: embOn,
      perItemGuard: true,
      sanitize: (id) => {
        if (id === "boom") throw new Error("bad id")
        return id
      },
    })
    expect(guarded).toHaveLength(1)
    expect(guarded[0]?.title).toBe("ok")
    expect(guarded[0]?.snippet).toHaveLength(300)
    expect(guarded[0]?.snippet.includes("\n")).toBe(false)
    expect(guarded[0]?.snippet.includes(" ")).toBe(true)
  })
})

describe("D2.2 resolveCanonCandidateEmbeddingsBatch 批量向量解析与回退", () => {
  beforeEach(() => {
    mocks.fetchEmbedding.mockReset()
    mocks.fetchEmbeddingsBatch.mockReset()
  })

  it("handles empty input, offline/disabled guards, batch + fallbackSingle, and error recovery", async () => {
    expect(await resolveCanonCandidateEmbeddingsBatch([])).toEqual([])

    expect(
      await resolveCanonCandidateEmbeddingsBatch(["a", "b"], {
        offlineMode: true,
        embeddingConfig: embOn,
      }),
    ).toEqual([undefined, undefined])

    expect(
      await resolveCanonCandidateEmbeddingsBatch(["a"], {
        offlineMode: false,
        embeddingConfig: { ...embOn, enabled: false },
      }),
    ).toEqual([undefined])

    expect(
      await resolveCanonCandidateEmbeddingsBatch(["a"], {
        offlineMode: false,
        embeddingConfig: { ...embOn, model: "" },
      }),
    ).toEqual([undefined])

    mocks.fetchEmbedding.mockResolvedValueOnce([0.3, 0.4])
    mocks.fetchEmbeddingsBatch.mockImplementationOnce(
      async (
        texts: readonly string[],
        _cfg: EmbeddingConfig,
        opts?: { fallbackSingle?: (text: string) => Promise<number[] | undefined> },
      ) => {
        const single = await opts?.fallbackSingle?.(texts[1] ?? "")
        return [[0.1, 0.2], single]
      },
    )
    const batchOut = await resolveCanonCandidateEmbeddingsBatch(["first", "second"], {
      offlineMode: false,
      embeddingConfig: embOn,
    })
    expect(batchOut).toEqual([[0.1, 0.2], [0.3, 0.4]])

    const onError = vi.fn()
    mocks.fetchEmbeddingsBatch.mockRejectedValueOnce(new Error("batch transport down"))
    const errOut = await resolveCanonCandidateEmbeddingsBatch(["z1", "z2"], {
      offlineMode: false,
      embeddingConfig: embOn,
      onError,
    })
    expect(errOut).toEqual([undefined, undefined])
    expect(onError).toHaveBeenCalledTimes(1)
  })
})
