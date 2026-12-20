// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"

const fsMocks = vi.hoisted(() => ({
  readFile: vi.fn<(path: string) => Promise<string>>(async () => ""),
  writeFile: vi.fn(async () => {}),
  writeFileAtomic: vi.fn<(path: string, content: string) => Promise<void>>(async () => {}),
  listDirectory: vi.fn<
    (path: string) => Promise<Array<{ name: string; path: string; is_dir: boolean }>>
  >(async () => []),
  createDirectory: vi.fn(async () => {}),
}))

const invokeMock = vi.hoisted(() => vi.fn())
const pdfMocks = vi.hoisted(() => ({
  validateExportTarget: vi.fn<() => string | null>(() => null),
  exportPdf: vi.fn(async () => ({ target: "", pages: 3 })),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: fsMocks.readFile,
    writeFile: fsMocks.writeFile,
    writeFileAtomic: fsMocks.writeFileAtomic,
    listDirectory: fsMocks.listDirectory,
    createDirectory: fsMocks.createDirectory,
  }
})

vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
}))

vi.mock("@/lib/export/pdf-client", () => ({
  validateExportTarget: pdfMocks.validateExportTarget,
  exportPdf: pdfMocks.exportPdf,
}))

vi.mock("../chapter/chapter-ingest", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../chapter/chapter-ingest")>()
  return {
    ...actual,
    listSnapshots: vi.fn(async () => []),
    loadSnapshot: vi.fn(async () => null),
  }
})

vi.mock("../character/character-state", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../character/character-state")>()
  return {
    ...actual,
    loadCharacterStates: vi.fn(async () => null),
  }
})

vi.mock("../planning/foreshadowing-tracker", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../planning/foreshadowing-tracker")>()
  return {
    ...actual,
    loadForeshadowingTracker: vi.fn(async () => null),
  }
})

vi.mock("../character/character-cognition", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../character/character-cognition")>()
  return {
    ...actual,
    loadCognitionState: vi.fn(async () => null),
  }
})

import {
  countFinalChapters,
  exportNovelPdf,
  exportNovelTxt,
  finalizeManuscript,
  inspectExportableChapters,
  stripMarkdownForPlainText,
} from "./export"

const PROJ = "/proj"

beforeEach(() => {
  vi.clearAllMocks()
  fsMocks.readFile.mockResolvedValue("")
  fsMocks.writeFile.mockResolvedValue(undefined)
  fsMocks.writeFileAtomic.mockResolvedValue(undefined)
  fsMocks.listDirectory.mockResolvedValue([])
  fsMocks.createDirectory.mockResolvedValue(undefined)
  pdfMocks.validateExportTarget.mockReturnValue(null)
  pdfMocks.exportPdf.mockResolvedValue({ target: "", pages: 3 })
  invokeMock.mockResolvedValue({
    success: true,
    exportedPath: "/out/book",
    chapterCount: 1,
    message: "ok",
  })
})

describe("export (Wave 30 branch coverage)", () => {
  it("stripMarkdownForPlainText 覆盖空白输入与围栏代码块内外保留", () => {
    expect(stripMarkdownForPlainText("   \n\t  ")).toBe("")
    const md = [
      "# 标题",
      "```ts",
      "const code = 1   ",
      "```",
      "---",
      "正文**加粗** _斜体_。",
    ].join("\n")
    const plain = stripMarkdownForPlainText(md)
    expect(plain).toContain("标题")
    expect(plain).toContain("const code = 1")
    expect(plain).toContain("正文加粗 斜体。")
    expect(plain).not.toContain("```")
  })

  it("inspectExportableChapters 与 countFinalChapters 覆盖非正边界、隐式 range、无章号、外部路径、仅草稿与已带【草稿】前缀", async () => {
    const fileContents: Record<string, string> = {
      "/proj/wiki/chapters/epilogue.md": "---\ntitle: 无章号终稿\n---\n\n\u3000\u3000已缩进段落。",
      "/other/outside-draft.md":
        "---\ntitle: 【草稿】外置草稿\nchapter_status: draft\n---\n\n草稿内容。",
      "/proj/wiki/chapters/chapter-002.md":
        "---\ntitle: 第二章\nchapter_number: 2\nchapter_status: draft\n---\n\n",
    }
    fsMocks.listDirectory.mockResolvedValue([
      { name: "epilogue.md", path: "/proj/wiki/chapters/epilogue.md", is_dir: false },
      { name: "outside-draft.md", path: "/other/outside-draft.md", is_dir: false },
      { name: "chapter-002.md", path: "/proj/wiki/chapters/chapter-002.md", is_dir: false },
    ])
    fsMocks.readFile.mockImplementation(async (p: string) => fileContents[p] ?? "")

    // 非正 startChapter/endChapter (0 / -2) 归一化为 null -> 隐式 mode="all"
    const allWithDrafts = await inspectExportableChapters(PROJ, {
      startChapter: 0,
      endChapter: -2,
      includeDrafts: true,
    })
    expect(allWithDrafts.finalCount).toBe(1)
    expect(allWithDrafts.draftCount).toBe(2)
    expect(allWithDrafts.finalChapters[0]?.chapterNumber).toBe(0)

    // 仅含无章号终稿：minChapter / maxChapter 为 null
    const finalOnly = await inspectExportableChapters(PROJ, { includeDrafts: false })
    expect(finalOnly.minChapter).toBeNull()
    expect(finalOnly.maxChapter).toBeNull()

    // 隐式 mode="range"（仅传 startChapter=1）：过滤掉 chapterNumber===null 的 epilogue.md，且仅剩草稿使 activeList 为空回退 inRange
    const ranged = await inspectExportableChapters(PROJ, {
      startChapter: 1,
      includeDrafts: false,
    })
    expect(ranged.finalCount).toBe(0)
    expect(ranged.draftCount).toBe(1)
    expect(ranged.minChapter).toBe(2)
    expect(ranged.maxChapter).toBe(2)

    // countFinalChapters 覆盖 loadFinalChapters 中 chapterNumber ?? 0
    expect(await countFinalChapters(PROJ)).toBe(1)
  })

  it("exportNovelTxt / exportNovelPdf / finalizeManuscript 覆盖反向范围、无 BOM、无缩进、空正文、默认书名、空 target 回退与草稿提示", async () => {
    // 1) 反向范围 start > end -> loadScopedChapters 直接返回 [] (L344)
    const reversedTxt = await exportNovelTxt({
      projectPath: PROJ,
      exportPath: "/out/empty.txt",
      startChapter: 5,
      endChapter: 2,
    })
    expect(reversedTxt.success).toBe(false)

    // 2) PDF 空章节列表返回失败 (L702)
    const emptyPdf = await exportNovelPdf({
      projectPath: PROJ,
      exportPath: "/out/empty.pdf",
    })
    expect(emptyPdf.success).toBe(false)
    expect(emptyPdf.message).toContain("没有可导出的章节")

    // 3) 终稿 TXT：无 BOM、已缩进段落不重复缩进、空正文仅输出标题、无草稿文案
    const contents: Record<string, string> = {
      "/proj/wiki/chapters/chapter-001.md":
        "---\ntitle: 第一章\nchapter_number: 1\nchapter_status: final\n---\n\n\u3000\u3000自带缩进段落。",
      "/proj/wiki/chapters/chapter-002.md":
        "---\ntitle: 第二章空正文\nchapter_number: 2\nchapter_status: final\n---\n\n   ",
      "/proj/wiki/chapters/chapter-003.md":
        "---\ntitle: 【草稿】第三章\nchapter_number: 3\nchapter_status: draft\n---\n\n草稿正文。",
    }
    fsMocks.listDirectory.mockResolvedValue([
      { name: "chapter-001.md", path: "/proj/wiki/chapters/chapter-001.md", is_dir: false },
      { name: "chapter-002.md", path: "/proj/wiki/chapters/chapter-002.md", is_dir: false },
      { name: "chapter-003.md", path: "/proj/wiki/chapters/chapter-003.md", is_dir: false },
    ])
    fsMocks.readFile.mockImplementation(async (p: string) => contents[p] ?? "")

    const txtRes = await exportNovelTxt({
      projectPath: PROJ,
      exportPath: "/out/final.txt",
      includeBom: false,
      firstLineIndent: false,
      includeDrafts: false,
    })
    expect(txtRes.success).toBe(true)
    expect(txtRes.message).toBe("TXT 导出完成：2 章")
    const writtenTxt = String(fsMocks.writeFileAtomic.mock.calls[0]?.[1] ?? "")
    expect(writtenTxt.startsWith("\uFEFF")).toBe(false)
    expect(writtenTxt).toContain("第一章\n\n自带缩进段落。")
    expect(writtenTxt).toContain("第二章空正文")

    // 4) PDF 含草稿 + 缺省 title（回退“小说书稿”）+ report.target 为空（回退 exportPath）
    const pdfRes = await exportNovelPdf({
      projectPath: PROJ,
      exportPath: "/out/with-draft.pdf",
      title: "   ",
      includeDrafts: true,
    })
    expect(pdfRes.success).toBe(true)
    expect(pdfRes.exportedPath).toBe("/out/with-draft.pdf")
    expect(pdfRes.draftCount).toBe(1)
    expect(pdfRes.message).toBe("PDF 导出完成：3 章（含 1 章草稿），共 3 页")
    expect(pdfMocks.exportPdf).toHaveBeenCalledWith(
      PROJ,
      "/out/with-draft.pdf",
      "小说书稿",
      expect.arrayContaining(["【草稿】第三章"]),
    )

    // 5) finalizeManuscript 带 includeDrafts=true 透传 { scope: resolvedScope } (L844)
    const finRes = await finalizeManuscript({
      projectPath: PROJ,
      exportDir: "/out/final-pack",
      includeDrafts: true,
    })
    expect(finRes.success).toBe(true)
    expect(finRes.artifacts.length).toBeGreaterThanOrEqual(3)
  })
})
