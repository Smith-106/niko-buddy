import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  loadChapterList,
  loadMetadata,
  splitNovelIntoChapters,
  splitNovelTextToChapters,
} from "./analysis-engine"

const fsMocks = vi.hoisted(() => ({
  createDirectory: vi.fn(),
  writeFile: vi.fn(),
  readFile: vi.fn(),
  readFileAsBase64: vi.fn(),
  listDirectory: vi.fn(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
      createDirectory: fsMocks.createDirectory,
      writeFile: fsMocks.writeFile,
      readFile: fsMocks.readFile,
      readFileAsBase64: fsMocks.readFileAsBase64,
      listDirectory: fsMocks.listDirectory,
    
  }
})

vi.mock("./library-store", () => ({
  findBookLibraryEntry: vi.fn(async () => null),
  upsertBookLibraryEntry: vi.fn(async () => undefined),
}))

import { findBookLibraryEntry, upsertBookLibraryEntry } from "./library-store"

beforeEach(() => {
  for (const mock of Object.values(fsMocks)) mock.mockReset()
  vi.mocked(findBookLibraryEntry).mockReset()
  vi.mocked(upsertBookLibraryEntry).mockReset()
  vi.mocked(findBookLibraryEntry).mockResolvedValue(undefined)
  vi.mocked(upsertBookLibraryEntry).mockResolvedValue(undefined)
})

const sourceText = `第1章 初入江湖
江湖正文开始。
第2章 夜探
夜探正文开始。
第3章 惊变
惊变正文开始。`

describe("splitNovelIntoChapters", () => {
  it("拆分章节 + 写 md 文件 + 元数据 + 注册 library + 进度回调", async () => {
    fsMocks.readFile.mockResolvedValue(sourceText)
    fsMocks.createDirectory.mockResolvedValue(undefined)
    fsMocks.writeFile.mockResolvedValue(undefined)
    const onProgress = vi.fn()

    const result = await splitNovelIntoChapters(
      "E:/Novel/raw.txt",
      "E:/Novel",
      { provider: "openai" } as never,
      onProgress,
    )

    expect(result.success).toBe(true)
    expect(result.bookId).toMatch(/^book-/)
    expect(result.metadata.totalChapters).toBe(3)
    expect(result.metadata.totalWords).toBeGreaterThan(0)
    expect(result.metadata.sourceType).toBe("file")
    expect(result.chapters).toHaveLength(3)
    expect(result.chapters[0].title).toBe("第1章 初入江湖")
    expect(result.chapters[0].order).toBe(1)
    expect(result.chapters[0].id).toBe("ch-0001")
    // 目录创建 5 次（book-analysis / bookPath / chapters / characters / skills）
    expect(fsMocks.createDirectory).toHaveBeenCalledTimes(5)
    // 写了 3 个章节 md + 1 个 metadata.json
    expect(fsMocks.writeFile).toHaveBeenCalledTimes(4)
    expect(upsertBookLibraryEntry).toHaveBeenCalledTimes(1)
    // 进度回调：reading_file + splitting_chapters 多阶段
    expect(onProgress).toHaveBeenCalled()
    const stages = onProgress.mock.calls.map((c) => c[0].stage)
    expect(stages).toContain("reading_file")
    expect(stages).toContain("splitting_chapters")
  })

  it("识别带空格的行首章节，并忽略正文中的第X章", async () => {
    fsMocks.readFile.mockResolvedValue(`书名\n\n第 1 章  磨偏的鞋底\n正文提到第三章，不应切章。\n\n第 2 章  互撕\n这里是第二章正文，不应再切一章。`)
    fsMocks.createDirectory.mockResolvedValue(undefined)
    fsMocks.writeFile.mockResolvedValue(undefined)

    const result = await splitNovelIntoChapters(
      "E:/Novel/raw.txt",
      "E:/Novel",
      { provider: "openai" } as never,
    )

    expect(result.metadata.totalChapters).toBe(2)
    expect(result.chapters.map((chapter) => chapter.title)).toEqual([
      "第 1 章  磨偏的鞋底",
      "第 2 章  互撕",
    ])
    expect(result.metadata.totalWords).toBeGreaterThan(result.chapters[0].wordCount)
  })

  it("readFile 失败 → throw 读取文件失败", async () => {
    fsMocks.readFile.mockRejectedValue(new Error("not found"))
    await expect(
      splitNovelIntoChapters("E:/Novel/raw.txt", "E:/Novel", {} as never),
    ).rejects.toThrow("读取文件失败: not found")
  })

  it("readFile 以非 Error reject → String(error) 拼入异常消息", async () => {
    fsMocks.readFile.mockRejectedValue("io-string")
    await expect(
      splitNovelIntoChapters("E:/Novel/raw.txt", "E:/Novel", {} as never),
    ).rejects.toThrow("读取文件失败: io-string")
  })

  it("没有章节标记 → throw", async () => {
    fsMocks.readFile.mockResolvedValue("无章节标记的正文内容。")
    await expect(
      splitNovelIntoChapters("E:/Novel/raw.txt", "E:/Novel", {} as never),
    ).rejects.toThrow("未能识别到章节标记")
  })

  it("命中 library 重复 → 复用 bookId 不建目录", async () => {
    fsMocks.readFile.mockResolvedValue(sourceText)
    vi.mocked(findBookLibraryEntry).mockResolvedValue({
      bookId: "book-999",
      sourcePath: "E:/Novel/raw.txt",
      contentHash: "hash",
      title: "raw",
      totalChapters: 3,
      totalWords: 10,
      charactersCount: 1,
      skillsCount: 1,
      status: "completed",
      createdAt: 100,
      updatedAt: 200,
    })

    const result = await splitNovelIntoChapters("E:/Novel/raw.txt", "E:/Novel", {} as never, vi.fn())

    expect(result.bookId).toBe("book-999")
    // 复用路径不创建目录
    expect(fsMocks.createDirectory).not.toHaveBeenCalled()
    expect(result.metadata.createdAt).toBe(100)
  })

  it("signal aborted → throw 用户取消分析", async () => {
    fsMocks.readFile.mockResolvedValue(sourceText)
    const controller = new AbortController()
    controller.abort()
    await expect(
      splitNovelIntoChapters("E:/Novel/raw.txt", "E:/Novel", {} as never, undefined, controller.signal),
    ).rejects.toThrow("用户取消分析")
  })

  it("循环内 signal aborted → throw 用户取消分析（首个章节读取后取消）", async () => {
    fsMocks.readFile.mockImplementation(async (path: string) => {
      if (path === "E:/Novel/raw.txt") return sourceText
      return "章节内容"
    })
    const controller = new AbortController()
    // 在章节循环中（读取第一个章节文件后）触发 abort
    fsMocks.writeFile.mockImplementationOnce(async () => {
      controller.abort()
    })
    fsMocks.writeFile.mockResolvedValue(undefined)
    fsMocks.createDirectory.mockResolvedValue(undefined)

    await expect(
      splitNovelIntoChapters("E:/Novel/raw.txt", "E:/Novel", {} as never, undefined, controller.signal),
    ).rejects.toThrow("用户取消分析")
  })

  it("无文件名（路径以斜杠结尾）→ 未命名作品标题", async () => {
    fsMocks.readFile.mockResolvedValue(sourceText)
    const result = await splitNovelIntoChapters("E:/Novel/", "E:/Novel", {} as never)
    expect(result.metadata.title).toBe("未命名作品")
  })

  it("SPEC-2: HTML 与 EPUB 源文件经 readNormalizedImportSource 清洗剥离脚本水印并成功拆章", async () => {
    fsMocks.createDirectory.mockResolvedValue(undefined)
    fsMocks.writeFile.mockResolvedValue(undefined)
    fsMocks.readFile.mockResolvedValue(`
      <html>
        <head><style>.ad{display:none}</style><script>evil()</script></head>
        <body>
          <p>请记住本站域名：www.pirate-novel.com 手机版阅读网址</p>
          <h1>第1章 雨夜</h1><p>灯火明灭。</p>
          <h1>第2章 破晓</h1><p>天边泛白。</p>
        </body>
      </html>
    `)

    const result = await splitNovelIntoChapters("E:/Novel/story.html", "E:/Novel", {} as never)
    expect(result.metadata.totalChapters).toBe(2)
    expect(result.chapters[0]?.title).toBe("第1章 雨夜")
    expect(String(fsMocks.writeFile.mock.calls[0]?.[1])).not.toContain("evil()")
    expect(String(fsMocks.writeFile.mock.calls[0]?.[1])).not.toContain("pirate-novel")
  })
})

describe("loadChapterList", () => {
  it("解析 md frontmatter + 过滤非 md + 排序 + 缺 wordCount 默认 0", async () => {
    fsMocks.listDirectory.mockResolvedValue([
      { name: "ch-0002.md", path: "E:/Novel/book-analysis/b1/chapters/ch-0002.md", is_dir: false },
      { name: "ch-0001.md", path: "E:/Novel/book-analysis/b1/chapters/ch-0001.md", is_dir: false },
      { name: "notes.txt", path: "E:/Novel/book-analysis/b1/chapters/notes.txt", is_dir: false },
      { name: "subdir", path: "E:/Novel/book-analysis/b1/chapters/subdir", is_dir: true },
    ])
    fsMocks.readFile.mockImplementation(async (path: string) => {
      if (path.includes("ch-0001")) {
        return "---\nid: ch-0001\ntitle: 第1章 初入江湖\norder: 1\nwordCount: 100\n---\n正文"
      }
      if (path.includes("ch-0002")) {
        return "---\nid: ch-0002\ntitle: 第2章 夜探\norder: 2\n---\n正文（无 wordCount）"
      }
      return ""
    })

    const chapters = await loadChapterList("E:/Novel/book-analysis/b1")

    expect(chapters).toHaveLength(2)
    expect(chapters[0].chapterId).toBe("ch-0001")
    expect(chapters[0].order).toBe(1)
    expect(chapters[0].wordCount).toBe(100)
    expect(chapters[0].selected).toBe(false)
    expect(chapters[1].chapterId).toBe("ch-0002")
    expect(chapters[1].wordCount).toBe(0)
  })

  it("单个文件读取失败 → 跳过该章节并记 error", async () => {
    fsMocks.listDirectory.mockResolvedValue([
      { name: "ch-0001.md", path: "E:/Novel/book-analysis/b1/chapters/ch-0001.md", is_dir: false },
    ])
    fsMocks.readFile.mockRejectedValue(new Error("io"))

    const chapters = await loadChapterList("E:/Novel/book-analysis/b1")
    expect(chapters).toEqual([])
  })

  it("单个文件以非 Error reject → String(error) 记 error 并跳过", async () => {
    fsMocks.listDirectory.mockResolvedValue([
      { name: "ch-0001.md", path: "E:/Novel/book-analysis/b1/chapters/ch-0001.md", is_dir: false },
    ])
    fsMocks.readFile.mockRejectedValue("io-string")

    const chapters = await loadChapterList("E:/Novel/book-analysis/b1")
    expect(chapters).toEqual([])
  })

  it("frontmatter 缺 id/title/order 之一 → 跳过该章节（idMatch && titleMatch && orderMatch 假分支）", async () => {
    fsMocks.listDirectory.mockResolvedValue([
      { name: "ch-0001.md", path: "E:/Novel/book-analysis/b1/chapters/ch-0001.md", is_dir: false },
    ])
    fsMocks.readFile.mockResolvedValue("---\nid: ch-0001\ntitle: 只有 id 和 title\n---\n正文")

    const chapters = await loadChapterList("E:/Novel/book-analysis/b1")
    expect(chapters).toEqual([])
  })

  it("无 frontmatter 的 md → 跳过", async () => {
    fsMocks.listDirectory.mockResolvedValue([
      { name: "ch-0001.md", path: "E:/Novel/book-analysis/b1/chapters/ch-0001.md", is_dir: false },
    ])
    fsMocks.readFile.mockResolvedValue("# 第1章\n没有 frontmatter")

    const chapters = await loadChapterList("E:/Novel/book-analysis/b1")
    expect(chapters).toEqual([])
  })

  it("listDirectory 失败 → 返回空数组", async () => {
    fsMocks.listDirectory.mockRejectedValue(new Error("no dir"))
    const chapters = await loadChapterList("E:/Novel/book-analysis/b1")
    expect(chapters).toEqual([])
  })

  it("listDirectory 以非 Error reject → String(error) 记 error 并返回空数组", async () => {
    fsMocks.listDirectory.mockRejectedValue("no-dir-string")
    const chapters = await loadChapterList("E:/Novel/book-analysis/b1")
    expect(chapters).toEqual([])
  })
})

describe("loadMetadata", () => {
  it("读取并解析 metadata.json", async () => {
    fsMocks.readFile.mockResolvedValue(JSON.stringify({
      title: "长夜书",
      totalChapters: 3,
      totalWords: 12000,
      sourceType: "file",
      createdAt: 1,
      updatedAt: 2,
    }))
    const meta = await loadMetadata("E:/Novel/book-analysis/b1")
    expect(meta?.title).toBe("长夜书")
    expect(meta?.totalChapters).toBe(3)
  })

  it("读取/解析失败 → null", async () => {
    fsMocks.readFile.mockRejectedValue(new Error("missing"))
    expect(await loadMetadata("E:/Novel/book-analysis/b1")).toBeNull()

    fsMocks.readFile.mockResolvedValue("{not-json")
    expect(await loadMetadata("E:/Novel/book-analysis/b1")).toBeNull()
  })

  it("读取以非 Error reject → String(error) 记 error 并返回 null", async () => {
    fsMocks.readFile.mockRejectedValue("missing-string")
    expect(await loadMetadata("E:/Novel/book-analysis/b1")).toBeNull()
  })
})

describe("loadChapterList：单章解析异常不拖垮整表", () => {
  it("readFile 返回非字符串 → 单章解析抛错被吞（logger.error）并跳过该章", async () => {
    const { logger } = await import("@/lib/utils")
    const spy = vi.spyOn(logger, "error").mockImplementation(() => {})
    fsMocks.listDirectory.mockResolvedValue([
      { name: "ch-0001.md", path: "E:/Novel/book-analysis/b1/chapters/ch-0001.md", is_dir: false },
      { name: "ch-0002.md", path: "E:/Novel/book-analysis/b1/chapters/ch-0002.md", is_dir: false },
    ])
    fsMocks.readFile.mockImplementation(async (path: string) => {
      if (path.includes("ch-0001")) return undefined as unknown as string
      return "---\nid: ch-0002\ntitle: 第2章 夜探\norder: 2\n---\n正文"
    })

    const chapters = await loadChapterList("E:/Novel/book-analysis/b1")

    expect(chapters.map((c) => c.chapterId)).toEqual(["ch-0002"])
    expect(spy).toHaveBeenCalled()
    spy.mockRestore()
  })
})

describe("P1-03 splitNovelTextToChapters（纯内存零 IO 拆章）", () => {
  it("剥离 UTF-8 BOM 与 CRLF，识别中英文/全角/多分隔符章节标题，不误切正文内第X章", () => {
    const raw = [
      "\uFEFF前言文字，不形成章节。",
      "",
      "第一章：雾起长街",
      "林深走进雨幕，心中默念第三章的线索，此处不应切章。",
      "",
      "第 02 回  暗涌",
      "夜风拂过石阶。",
      "",
      "第十二节·旧誓",
      "旧誓重提。",
      "",
      "第１３章 破局",
      "全角数字章节。",
      "",
      "Chapter 14: Dawn",
      "Final paragraph.",
    ].join("\r\n")

    const chapters = splitNovelTextToChapters(raw)

    // 纯内存零 IO：绝不触碰 fs 或 library-store
    expect(fsMocks.readFile).not.toHaveBeenCalled()
    expect(fsMocks.writeFile).not.toHaveBeenCalled()
    expect(fsMocks.createDirectory).not.toHaveBeenCalled()
    expect(findBookLibraryEntry).not.toHaveBeenCalled()
    expect(upsertBookLibraryEntry).not.toHaveBeenCalled()

    expect(chapters).toHaveLength(5)
    expect(chapters.map((c) => ({ order: c.order, num: c.detectedChapterNumber, title: c.title }))).toEqual([
      { order: 1, num: 1, title: "第一章：雾起长街" },
      { order: 2, num: 2, title: "第 02 回  暗涌" },
      { order: 3, num: 12, title: "第十二节·旧誓" },
      { order: 4, num: 13, title: "第１３章 破局" },
      { order: 5, num: 14, title: "Chapter 14: Dawn" },
    ])
    expect(chapters[0]!.body).toContain("第三章的线索")
    expect(chapters[0]!.body).not.toContain("\r")
    expect(chapters[0]!.wordCount).toBe(chapters[0]!.body.replace(/\s+/g, "").length)
    expect(chapters[0]!.preview.length).toBeGreaterThan(0)
    expect(chapters[0]!.preview.length).toBeLessThanOrEqual(120)
  })

  it("无章节标记或空白文本返回空数组", () => {
    expect(splitNovelTextToChapters("")).toEqual([])
    expect(splitNovelTextToChapters("   \r\n  ")).toEqual([])
    expect(splitNovelTextToChapters("一段没有章节标题的普通散文。")).toEqual([])
  })

  it("DEF-W2-075: 内存拆章与落盘 frontmatter wordCount 均统一经 countChapterBodyWords 计算（忽略全角空白与首行 H1）", async () => {
    const raw = `第1章 初见\n# 首行重复标题\n　　这是正文\t内容。`
    const inMemory = splitNovelTextToChapters(raw)
    expect(inMemory).toHaveLength(1)
    expect(inMemory[0]!.wordCount).toBe("这是正文内容。".length)

    fsMocks.readFile.mockResolvedValue(raw)
    fsMocks.createDirectory.mockResolvedValue(undefined)
    fsMocks.writeFile.mockResolvedValue(undefined)

    const diskResult = await splitNovelIntoChapters("E:/Novel/raw.txt", "E:/Novel", {} as never)
    expect(diskResult.chapters[0]?.wordCount).toBe(inMemory[0]!.wordCount)
    expect(diskResult.metadata.totalWords).toBe(inMemory[0]!.wordCount)
    const chapterWriteCall = fsMocks.writeFile.mock.calls.find(([p]) => String(p).endsWith("ch-0001.md"))
    expect(chapterWriteCall?.[1]).toContain(`wordCount: ${inMemory[0]!.wordCount}`)
  })
})
