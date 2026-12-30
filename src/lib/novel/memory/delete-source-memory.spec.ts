import { beforeEach, describe, expect, it, vi } from "vitest"

const fsMocks = vi.hoisted(() => ({
  createDirectory: vi.fn(),
  deleteFile: vi.fn(),
  fileExists: vi.fn(),
  listDirectory: vi.fn(),
  readFile: vi.fn(),
  writeFile: vi.fn(),
  writeFileAtomic: vi.fn(),
}))

const embeddingMocks = vi.hoisted(() => ({
  removePageEmbedding: vi.fn(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
      createDirectory: fsMocks.createDirectory,
      deleteFile: fsMocks.deleteFile,
      fileExists: fsMocks.fileExists,
      listDirectory: fsMocks.listDirectory,
      readFile: fsMocks.readFile,
      writeFile: fsMocks.writeFile,
      writeFileAtomic: fsMocks.writeFileAtomic,
    
  }
})

vi.mock("@/lib/embedding", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/embedding")>()
  return {
    ...actual,
    removePageEmbedding: embeddingMocks.removePageEmbedding,
  }
})

const loggerMocks = vi.hoisted(() => ({
  error: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
}))

vi.mock("@/lib/utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/utils")>()
  return {
    ...actual,
      logger: loggerMocks,
    
  }
})

import {
  deleteNovelSourceMemory,
  getOutlineSnapshotNumberFromPath,
  previewDeleteNovelSourceMemory,
} from "./delete-source-memory"
import { deleteChapterSnapshots } from "@/lib/novel/chapter/chapter-ingest"
import { deleteChapterSnapshots as realDeleteChapterSnapshots } from "../chapter/chapter-ingest-extraction"

vi.mock("@/lib/novel/chapter/chapter-ingest", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter/chapter-ingest")>()
  return {
    ...actual,
      deleteChapterSnapshots: vi.fn(),
    
  }
})

describe("deleteNovelSourceMemory", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("deletes chapter snapshots by chapter_number before the page disappears", async () => {
    await deleteNovelSourceMemory("/project", {
      kind: "chapter",
      pagePath: "/project/wiki/chapters/chapter-012.md",
      content: "---\nchapter_number: 12\n---\n# 第十二章\n",
    })

    expect(deleteChapterSnapshots).toHaveBeenCalledWith("/project", 12, {
      chapterPath: "/project/wiki/chapters/chapter-012.md",
    })
  })

  it("deletes outline snapshots using the same filename hash as outline ingest", async () => {
    const outlinePath = "/project/wiki/outlines/人物小传/主角.md"
    const expected = getOutlineSnapshotNumberFromPath(outlinePath)

    await deleteNovelSourceMemory("/project", {
      kind: "outline",
      pagePath: outlinePath,
    })

    expect(expected).toBeLessThan(0)
    expect(deleteChapterSnapshots).toHaveBeenCalledWith("/project", expected, {
      chapterPath: outlinePath,
    })
  })

  it("deletes entity pages that only came from the deleted chapter source", async () => {
    fsMocks.listDirectory.mockResolvedValueOnce([
      { name: "主角.md", path: "/project/wiki/entities/主角.md", is_dir: false },
    ])
    fsMocks.readFile.mockResolvedValueOnce([
      "---",
      "type: entity",
      'sources: ["012.snapshot.json"]',
      'source_type: "chapter"',
      "source_sequence: 12",
      "---",
      "# 主角",
    ].join("\n"))

    await deleteNovelSourceMemory("/project", {
      kind: "chapter",
      pagePath: "/project/wiki/chapters/chapter-012.md",
      content: "---\nchapter_number: 12\n---\n# 第十二章\n",
    })

    expect(fsMocks.deleteFile).toHaveBeenCalledWith("/project/wiki/entities/主角.md")
  })

  it("preserves entity pages that still reference other sources", async () => {
    fsMocks.listDirectory.mockResolvedValueOnce([
      { name: "主角.md", path: "/project/wiki/entities/主角.md", is_dir: false },
    ])
    fsMocks.readFile.mockResolvedValueOnce([
      "---",
      "type: entity",
      'sources: ["012.snapshot.json", "013.snapshot.json"]',
      'source_type: "chapter"',
      "source_sequence: 13",
      "---",
      "# 主角",
      "",
      "## 章节信息",
      "",
      "- **相关章节**: 12",
      "",
      "## 章节信息",
      "",
      "- **相关章节**: 13",
    ].join("\n"))

    await deleteNovelSourceMemory("/project", {
      kind: "chapter",
      pagePath: "/project/wiki/chapters/chapter-012.md",
      content: "---\nchapter_number: 12\n---\n# 第十二章\n",
    })

    expect(fsMocks.deleteFile).not.toHaveBeenCalledWith("/project/wiki/entities/主角.md")
    expect(fsMocks.writeFileAtomic).toHaveBeenCalledWith(
      "/project/wiki/entities/主角.md",
      expect.not.stringContaining("012.snapshot.json"),
    )
  })

  it("falls back to the chapter number embedded in the page path when content lacks chapter_number", async () => {
    await deleteNovelSourceMemory("/project", {
      kind: "chapter",
      pagePath: "/project/wiki/chapters/chapter-007.md",
      content: "# 第七章\n\n没有 chapter_number 前注。",
    })
    expect(deleteChapterSnapshots).toHaveBeenCalledWith("/project", 7, {
      chapterPath: "/project/wiki/chapters/chapter-007.md",
    })
  })

  it("falls back to the page path number when chapter_number is not a positive integer", async () => {
    // NaN parse → skip frontmatter, use path number
    await deleteNovelSourceMemory("/project", {
      kind: "chapter",
      pagePath: "/project/wiki/chapters/chapter-003.md",
      content: "---\nchapter_number: abc\n---\n# 第三章\n",
    })
    expect(deleteChapterSnapshots).toHaveBeenCalledWith("/project", 3, {
      chapterPath: "/project/wiki/chapters/chapter-003.md",
    })
    // zero / negative → not > 0 → use path number
    await deleteNovelSourceMemory("/project", {
      kind: "chapter",
      pagePath: "/project/wiki/chapters/chapter-004.md",
      content: "---\nchapter_number: 0\n---\n# 第四章\n",
    })
    expect(deleteChapterSnapshots).toHaveBeenCalledWith("/project", 4, {
      chapterPath: "/project/wiki/chapters/chapter-004.md",
    })
    // digit string that overflows parseInt to Infinity → not finite → path number
    await deleteNovelSourceMemory("/project", {
      kind: "chapter",
      pagePath: "/project/wiki/chapters/chapter-005.md",
      content: `---\nchapter_number: ${'9'.repeat(400)}\n---\n# 第五章\n`,
    })
    expect(deleteChapterSnapshots).toHaveBeenCalledWith("/project", 5, {
      chapterPath: "/project/wiki/chapters/chapter-005.md",
    })
  })

  it("falls back to the page path number when content is absent", async () => {
    await deleteNovelSourceMemory("/project", {
      kind: "chapter",
      pagePath: "/project/wiki/chapters/chapter-006.md",
    })
    expect(deleteChapterSnapshots).toHaveBeenCalledWith("/project", 6, {
      chapterPath: "/project/wiki/chapters/chapter-006.md",
    })
  })

  it("returns early (no snapshot delete) when the page path has no number", async () => {
    await deleteNovelSourceMemory("/project", {
      kind: "chapter",
      pagePath: "/project/wiki/chapters/前言.md",
      content: "# 前言",
    })
    expect(deleteChapterSnapshots).not.toHaveBeenCalled()
  })

  it("returns early when the page path number overflows to non-finite", async () => {
    const huge = "9".repeat(400)
    await deleteNovelSourceMemory("/project", {
      kind: "chapter",
      pagePath: `/project/wiki/chapters/chapter-${huge}.md`,
    })
    expect(deleteChapterSnapshots).not.toHaveBeenCalled()
  })

  it("skips entity files that do not reference the deleted snapshot source", async () => {
    fsMocks.listDirectory.mockResolvedValueOnce([
      { name: "配角.md", path: "/project/wiki/entities/配角.md", is_dir: false },
    ])
    fsMocks.readFile.mockResolvedValueOnce([
      "---",
      "type: entity",
      'sources: ["013.snapshot.json"]',
      "---",
      "# 配角",
    ].join("\n"))
    await deleteNovelSourceMemory("/project", {
      kind: "chapter",
      pagePath: "/project/wiki/chapters/chapter-012.md",
      content: "---\nchapter_number: 12\n---\n# 第十二章\n",
    })
    expect(fsMocks.deleteFile).not.toHaveBeenCalledWith("/project/wiki/entities/配角.md")
    expect(fsMocks.writeFileAtomic).not.toHaveBeenCalled()
  })

  it("recurses into entity subdirectories when flattening entity files", async () => {
    fsMocks.listDirectory.mockResolvedValueOnce([
      { name: "门派", path: "/project/wiki/entities/门派", is_dir: true, children: [
        { name: "弟子.md", path: "/project/wiki/entities/门派/弟子.md", is_dir: false },
      ] },
      { name: "杂物.txt", path: "/project/wiki/entities/杂物.txt", is_dir: false },
    ])
    fsMocks.readFile.mockResolvedValueOnce([
      "---",
      'sources: ["012.snapshot.json"]',
      "---",
      "# 弟子",
    ].join("\n"))
    await deleteNovelSourceMemory("/project", {
      kind: "chapter",
      pagePath: "/project/wiki/chapters/chapter-012.md",
      content: "---\nchapter_number: 12\n---\n# 第十二章\n",
    })
    expect(fsMocks.deleteFile).toHaveBeenCalledWith("/project/wiki/entities/门派/弟子.md")
    expect(fsMocks.deleteFile).not.toHaveBeenCalledWith("/project/wiki/entities/杂物.txt")
  })

  it("logs and continues when an entity file cannot be read", async () => {
    fsMocks.listDirectory.mockResolvedValueOnce([
      { name: "坏档.md", path: "/project/wiki/entities/坏档.md", is_dir: false },
    ])
    fsMocks.readFile.mockRejectedValueOnce(new Error("EACCES"))
    await deleteNovelSourceMemory("/project", {
      kind: "chapter",
      pagePath: "/project/wiki/chapters/chapter-012.md",
      content: "---\nchapter_number: 12\n---\n# 第十二章\n",
    })
    expect(loggerMocks.error).toHaveBeenCalledWith(
      "Delete Source Memory",
      "failed to clean entity source",
      expect.objectContaining({ path: "/project/wiki/entities/坏档.md", error: "EACCES" }),
    )
  })

  it("skips cleanup entirely when the entities directory listing fails", async () => {
    fsMocks.listDirectory.mockRejectedValueOnce(new Error("ENOENT"))
    await deleteNovelSourceMemory("/project", {
      kind: "chapter",
      pagePath: "/project/wiki/chapters/chapter-012.md",
      content: "---\nchapter_number: 12\n---\n# 第十二章\n",
    })
    expect(fsMocks.readFile).not.toHaveBeenCalled()
    expect(deleteChapterSnapshots).toHaveBeenCalledWith("/project", 12, {
      chapterPath: "/project/wiki/chapters/chapter-012.md",
    })
  })

  it("non-Error read failures are stringified in the log", async () => {
    fsMocks.listDirectory.mockResolvedValueOnce([
      { name: "坏档.md", path: "/project/wiki/entities/坏档.md", is_dir: false },
    ])
    fsMocks.readFile.mockRejectedValueOnce("raw string failure")
    await deleteNovelSourceMemory("/project", {
      kind: "chapter",
      pagePath: "/project/wiki/chapters/chapter-012.md",
      content: "---\nchapter_number: 12\n---\n# 第十二章\n",
    })
    expect(loggerMocks.error).toHaveBeenCalledWith(
      "Delete Source Memory",
      "failed to clean entity source",
      expect.objectContaining({ error: "raw string failure" }),
    )
  })

  it("R3-3B-CORR-001: deleteChapterSnapshots 因重复章源路径失配返回 false 时，绝不读取/篡改/删除正式章 wiki/entities", async () => {
    vi.mocked(deleteChapterSnapshots).mockResolvedValueOnce(false)
    fsMocks.listDirectory.mockResolvedValue([
      { name: "主角.md", path: "/project/wiki/entities/主角.md", is_dir: false },
    ])
    fsMocks.readFile.mockResolvedValue([
      "---",
      "type: entity",
      'sources: ["012.snapshot.json"]',
      "---",
      "# 主角",
    ].join("\n"))

    await deleteNovelSourceMemory("/project", {
      kind: "chapter",
      pagePath: "/project/wiki/chapters/chapter-012-dup.md",
      content: "---\nchapter_number: 12\n---\n# 第十二章 重复副本\n",
    })

    expect(deleteChapterSnapshots).toHaveBeenCalledWith("/project", 12, {
      chapterPath: "/project/wiki/chapters/chapter-012-dup.md",
    })
    expect(fsMocks.listDirectory).not.toHaveBeenCalled()
    expect(fsMocks.readFile).not.toHaveBeenCalled()
    expect(fsMocks.writeFileAtomic).not.toHaveBeenCalled()
    expect(fsMocks.deleteFile).not.toHaveBeenCalled()
  })

  it("W2-1: previewDeleteNovelSourceMemory returns snapshot number and doc relative path", async () => {
    const preview = await previewDeleteNovelSourceMemory("/project", {
      kind: "chapter",
      pagePath: "/project/wiki/chapters/chapter-012.md",
      content: "---\nchapter_number: 12\n---\n",
    })
    expect(preview.snapshotNumber).toBe(12)
    expect(preview.docRelPaths).toEqual(["chapters/chapter-012.md"])
    expect(preview.lineagePreview).toBeNull()

    const emptyPreview = await previewDeleteNovelSourceMemory("/project", {
      kind: "chapter",
      pagePath: "",
    })
    expect(emptyPreview).toEqual({ snapshotNumber: null, docRelPaths: [], lineagePreview: null })
  })
})

describe("R3-M05 deleteChapterSnapshots 绑定源路径防误删校验", () => {
  beforeEach(() => {
    vi.resetAllMocks()
    fsMocks.fileExists.mockResolvedValue(false)
    fsMocks.listDirectory.mockResolvedValue([])
    embeddingMocks.removePageEmbedding.mockResolvedValue(undefined)
  })

  it("快照绑定源路径与待删文件不一致时跳过删除快照并返回 false，仅清理该误删文件自身 stem 向量", async () => {
    fsMocks.readFile.mockImplementation(async (p: string) => {
      if (p === "/project/.novel/snapshots/012.snapshot.json") {
        return JSON.stringify({
          chapterNumber: 12,
          sourcePath: "wiki/chapters/chapter-012-real.md",
        })
      }
      throw new Error("ENOENT")
    })
    const bump = vi.fn()

    const deleted = await realDeleteChapterSnapshots("/project", 12, {
      onDataVersionBump: bump,
      chapterPath: "/project/wiki/chapters/chapter-012-dup.md",
    })

    expect(deleted).toBe(false)
    expect(fsMocks.deleteFile).not.toHaveBeenCalled()
    expect(bump).not.toHaveBeenCalled()
    expect(embeddingMocks.removePageEmbedding).toHaveBeenCalledTimes(1)
    expect(embeddingMocks.removePageEmbedding).toHaveBeenCalledWith("/project", "chapter-012-dup")
    expect(loggerMocks.warn).toHaveBeenCalledWith(
      "Chapter Ingest",
      "skip snapshot delete: bound chapter source path mismatch",
      expect.objectContaining({ chapterNumber: 12 }),
    )
  })

  it("快照绑定源路径与待删文件一致时删除快照并返回 true，同时按真实 stem 清理向量", async () => {
    fsMocks.readFile.mockImplementation(async (p: string) => {
      if (p === "/project/.novel/snapshots/012.snapshot.json") {
        return JSON.stringify({
          chapterNumber: 12,
          sourcePath: "wiki/chapters/chapter-012-real.md",
        })
      }
      throw new Error("ENOENT")
    })
    fsMocks.fileExists.mockImplementation(async (p: string) => p === "/project/.novel/snapshots/012.snapshot.json")
    const bump = vi.fn()

    const deleted = await realDeleteChapterSnapshots("/project", 12, {
      onDataVersionBump: bump,
      chapterPath: "/project/wiki/chapters/chapter-012-real.md",
    })

    expect(deleted).toBe(true)
    expect(fsMocks.deleteFile).toHaveBeenCalledWith("/project/.novel/snapshots/012.snapshot.json")
    expect(embeddingMocks.removePageEmbedding).toHaveBeenCalledWith("/project", "chapter-012")
    expect(embeddingMocks.removePageEmbedding).toHaveBeenCalledWith("/project", "012")
    expect(embeddingMocks.removePageEmbedding).toHaveBeenCalledWith("/project", "chapter-012-real")
    expect(bump).toHaveBeenCalledTimes(1)
  })

  it("R3-3B-CORR-002: Windows 盘符大小写差异（C:/proj/... vs c:/proj/...）视为同一源路径并正常删除返回 true", async () => {
    fsMocks.readFile.mockImplementation(async (p: string) => {
      if (p === "C:/proj/.novel/snapshots/012.snapshot.json") {
        return JSON.stringify({
          chapterNumber: 12,
          sourcePath: "C:/proj/wiki/chapters/chapter-012-real.md",
        })
      }
      throw new Error("ENOENT")
    })
    fsMocks.fileExists.mockImplementation(async (p: string) => p === "C:/proj/.novel/snapshots/012.snapshot.json")
    const bump = vi.fn()

    const deleted = await realDeleteChapterSnapshots("C:/proj", 12, {
      onDataVersionBump: bump,
      chapterPath: "c:/proj/wiki/chapters/chapter-012-real.md",
    })

    expect(deleted).toBe(true)
    expect(fsMocks.deleteFile).toHaveBeenCalledWith("C:/proj/.novel/snapshots/012.snapshot.json")
    expect(bump).toHaveBeenCalledTimes(1)
  })

  it("W2-1: previewDeleteNovelSourceMemory 与删章/删大纲血缘联动且永不漏清 wiki/entities 孤儿页", async () => {
    const wikiFtsNative = await import("@/lib/novel/context/wiki-fts-native")
    const previewSpy = vi.spyOn(wikiFtsNative, "previewDeleteChunkKgRefsNative").mockResolvedValue({
      docRelPaths: ["chapters/chapter-012.md"],
      lineageAvailable: true,
      removedEntityIds: [],
      removedEdgeIds: [],
      retainedEntityIds: [],
      removedWithEndpointRelations: [],
      healed: false,
      lineageLost: false,
    })

    // 既无章号也无文件路径 → 不调用 IPC
    const emptyPreview = await previewDeleteNovelSourceMemory("/project", {
      kind: "chapter",
      pagePath: "",
      content: "# 无章号",
    })
    expect(emptyPreview).toEqual({ snapshotNumber: null, docRelPaths: [], lineagePreview: null })
    expect(previewSpy).not.toHaveBeenCalled()

    // 有章号与相对路径 → 返回干跑预览结果
    const validPreview = await previewDeleteNovelSourceMemory("/project", {
      kind: "chapter",
      pagePath: "/project/wiki/chapters/chapter-012.md",
      content: "---\nchapter_number: 12\n---\n# 第十二章",
    })
    expect(validPreview.snapshotNumber).toBe(12)
    expect(validPreview.docRelPaths).toEqual(["chapters/chapter-012.md"])
    expect(validPreview.lineagePreview?.lineageAvailable).toBe(true)

    // 删章时清理 chunk_kg_refs 且仍执行 wiki/entities 清理（避免仅含实体页或旧章遗留孤儿）
    fsMocks.listDirectory.mockResolvedValueOnce([])
    await deleteNovelSourceMemory("/project", {
      kind: "chapter",
      pagePath: "/project/wiki/chapters/chapter-012.md",
      content: "---\nchapter_number: 12\n---\n# 第十二章",
    })
    expect(previewSpy).toHaveBeenCalledWith("/project", ["chapters/chapter-012.md"], 12, true)
    expect(fsMocks.listDirectory).toHaveBeenCalledWith("/project/wiki/entities")

    // 删大纲（snapshotNumber < 0）绝不因其他章存在血缘而跳过实体清理，且不误删章节血缘
    previewSpy.mockClear()
    fsMocks.listDirectory.mockResolvedValueOnce([])
    await deleteNovelSourceMemory("/project", {
      kind: "outline",
      pagePath: "/project/wiki/outlines/卷一.md",
      content: "# 卷一大纲",
    })
    expect(previewSpy).not.toHaveBeenCalled()
    expect(fsMocks.listDirectory).toHaveBeenCalledWith("/project/wiki/entities")
    previewSpy.mockRestore()
  })

  it("#196.2 删章时联动清理 .novel/chapters/{n}/ 场景分镜（大纲不删场景，且非 ENOENT 错误非阻断）", async () => {
    vi.mocked(deleteChapterSnapshots).mockResolvedValueOnce(true)
    fsMocks.listDirectory.mockResolvedValueOnce([])
    fsMocks.deleteFile.mockResolvedValue(undefined)

    await deleteNovelSourceMemory("/project", {
      kind: "chapter",
      pagePath: "/project/wiki/chapters/chapter-018.md",
      content: "---\nchapter_number: 18\n---\n# 第十八章",
    })

    expect(fsMocks.deleteFile).toHaveBeenCalledWith("/project/.novel/chapters/18/scenes.pending.json")
    expect(fsMocks.deleteFile).toHaveBeenCalledWith("/project/.novel/chapters/18/scenes.json")

    // 非 ENOENT 删除失败不阻断实体清理
    fsMocks.deleteFile.mockClear()
    vi.mocked(deleteChapterSnapshots).mockResolvedValueOnce(true)
    fsMocks.deleteFile.mockRejectedValueOnce(Object.assign(new Error("EACCES"), { code: "EACCES" }))
    fsMocks.listDirectory.mockResolvedValueOnce([])
    await expect(
      deleteNovelSourceMemory("/project", {
        kind: "chapter",
        pagePath: "/project/wiki/chapters/chapter-019.md",
        content: "---\nchapter_number: 19\n---\n# 第十九章",
      }),
    ).resolves.toBeUndefined()
    expect(loggerMocks.warn).toHaveBeenCalledWith(
      "Delete Source Memory",
      "deleteChapterScenes failed (non-fatal)",
      expect.objectContaining({ snapshotNumber: 19 }),
    )
  })

  it("SPEC-C-002 (#196.10): 删章触发 retractCanonTransaction，大纲/失配/无章号跳过，IPC 抛错非阻断告警", async () => {
    const canonBarrel = await import("../canon")
    const retractSpy = vi.spyOn(canonBarrel, "retractCanonTransaction").mockResolvedValue({
      retracted: 2,
      alreadyRetracted: 0,
      expiredAt: 1_700_000_000,
      maxRevision: 9,
    })

    try {
      // 1. 正常删章触发双时态回滚
      vi.mocked(deleteChapterSnapshots).mockResolvedValueOnce(true)
      fsMocks.listDirectory.mockResolvedValueOnce([])
      await deleteNovelSourceMemory("/project", {
        kind: "chapter",
        pagePath: "/project/wiki/chapters/chapter-021.md",
        content: "---\nchapter_number: 21\n---\n# 第二十一章",
      })
      expect(retractSpy).toHaveBeenCalledWith("/project", { chapterNumber: 21 })

      // 2. 删大纲 / 源路径失配返回 false / 无章号均不触发
      retractSpy.mockClear()
      vi.mocked(deleteChapterSnapshots).mockResolvedValueOnce(true)
      fsMocks.listDirectory.mockResolvedValueOnce([])
      await deleteNovelSourceMemory("/project", {
        kind: "outline",
        pagePath: "/project/wiki/outlines/卷二.md",
      })
      vi.mocked(deleteChapterSnapshots).mockResolvedValueOnce(false)
      await deleteNovelSourceMemory("/project", {
        kind: "chapter",
        pagePath: "/project/wiki/chapters/chapter-021-dup.md",
        content: "---\nchapter_number: 21\n---\n",
      })
      await deleteNovelSourceMemory("/project", {
        kind: "chapter",
        pagePath: "/project/wiki/chapters/序言.md",
        content: "# 序言",
      })
      expect(retractSpy).not.toHaveBeenCalled()

      // 3. retractCanonTransaction 抛错非阻断，记录 warn 且仍执行实体清理
      retractSpy.mockRejectedValueOnce(new Error("canon db busy"))
      vi.mocked(deleteChapterSnapshots).mockResolvedValueOnce(true)
      fsMocks.listDirectory.mockResolvedValueOnce([])
      await expect(
        deleteNovelSourceMemory("/project", {
          kind: "chapter",
          pagePath: "/project/wiki/chapters/chapter-022.md",
          content: "---\nchapter_number: 22\n---\n# 第二十二章",
        }),
      ).resolves.toBeUndefined()
      expect(loggerMocks.warn).toHaveBeenCalledWith(
        "Delete Source Memory",
        "retractCanonTransaction failed (non-fatal)",
        expect.objectContaining({ snapshotNumber: 22, error: "canon db busy" }),
      )
      expect(fsMocks.listDirectory).toHaveBeenCalledWith("/project/wiki/entities")
    } finally {
      retractSpy.mockRestore()
    }
  })
})
