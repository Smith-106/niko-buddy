// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"

const mockReadFile = vi.fn()
const mockWriteFileAtomic = vi.fn()
const mockLoadChapterList = vi.fn()
const mockLoadMetadata = vi.fn()
const mockLoadLibrary = vi.fn()
const mockLoadStyleStore = vi.fn()
const mockUpsertStyle = vi.fn()
const mockSetEnabledStyle = vi.fn()

vi.mock("@/commands/fs", () => ({
  readFile: (...args: unknown[]) => mockReadFile(...args),
  writeFileAtomic: (...args: unknown[]) => mockWriteFileAtomic(...args),
}))

vi.mock("../book-analysis/analysis-engine", () => ({
  loadChapterList: (...args: unknown[]) => mockLoadChapterList(...args),
  loadMetadata: (...args: unknown[]) => mockLoadMetadata(...args),
}))

vi.mock("../book-analysis/library-state", () => ({
  loadBookAnalysisLibraryState: (...args: unknown[]) => mockLoadLibrary(...args),
}))

vi.mock("../skills/writing-style-store", () => ({
  loadWritingStyleStore: (...args: unknown[]) => mockLoadStyleStore(...args),
  upsertWritingStylePreset: (...args: unknown[]) => mockUpsertStyle(...args),
  setEnabledWritingStyle: (...args: unknown[]) => mockSetEnabledStyle(...args),
}))

import {
  handleCompareBookAnalyses,
  handleImportBookAnalysisArtifacts,
  handleReadBookAnalysisChapters,
  handleUpsertWritingStylePreset,
} from "./main-control-steward-creative-book-analysis"

describe("main-control-steward-creative-book-analysis (Issue #59)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockWriteFileAtomic.mockResolvedValue(undefined)
  })

  it("read_book_analysis_chapters returns paginated chapters with micro-rhythm & 24D metrics, and blocks path traversal", async () => {
    const blocked = await handleReadBookAnalysisChapters("/proj", { bookId: "../evil" })
    expect(blocked).toContain("错误")

    mockLoadMetadata.mockResolvedValue({ title: "测试拆书" })
    mockLoadChapterList.mockResolvedValue([
      { chapterId: "ch-1", order: 1, title: "第一章" },
      { chapterId: "ch-2", order: 2, title: "第二章" },
    ])
    mockReadFile.mockImplementation(async (p: string) => {
      if (p.includes("ch-1")) return "“退婚！”他冷笑逼迫，门外追兵已经围住！"
      if (p.includes("ch-2")) return "古镜觉醒系统面板，灵气暴涨，当场打脸反转！"
      throw new Error("missing")
    })

    const raw = await handleReadBookAnalysisChapters("/proj", {
      bookId: "book-1",
      startChapter: 1,
      endChapter: 2,
      includeMetrics: true,
    })
    const parsed = JSON.parse(raw) as {
      ok: boolean
      returnedCount: number
      chapters: Array<{ microRhythm?: { tensionScore: number } }>
      aggregateDimensions24?: { dimensionCount: number }
      meta: { readOnly: boolean; llmCalls: number; diskWrites: number }
    }
    expect(parsed.ok).toBe(true)
    expect(parsed.returnedCount).toBe(2)
    expect(parsed.chapters[0]?.microRhythm?.tensionScore).toBeGreaterThan(0)
    expect(parsed.aggregateDimensions24?.dimensionCount).toBe(24)
    expect(parsed.meta).toEqual({ readOnly: true, llmCalls: 0, diskWrites: 0 })
  })

  it("compare_book_analyses computes zero-LLM benchmark matrix and optional fused preset", async () => {
    mockLoadLibrary.mockResolvedValue({
      books: [
        {
          id: "b1",
          metadata: { title: "书甲" },
          styleProfile: { samples: ["风急。门开。“走吧！”他甩袖转身。".repeat(5)] },
          structureProfile: null,
        },
        {
          id: "b2",
          metadata: { title: "书乙" },
          styleProfile: { samples: ["夜雨敲窗。“怎么着？”对方冷笑。".repeat(5)] },
          structureProfile: null,
        },
      ],
    })

    const raw = await handleCompareBookAnalyses("/proj", {
      bookIds: ["b1", "b2"],
      includeFusedPreset: true,
      trackLabel: "快节奏悬疑",
    })
    const parsed = JSON.parse(raw) as {
      ok: boolean
      matrix: { bookCount: number; styleDimensions: unknown[] }
      fusedStyleProfile?: { samples: unknown[]; voiceStyleGuide?: { punctuationStyle?: string } }
    }
    expect(parsed.ok).toBe(true)
    expect(parsed.matrix.bookCount).toBe(2)
    expect(parsed.matrix.styleDimensions).toHaveLength(24)
    expect(parsed.fusedStyleProfile?.samples).toEqual([])
    expect(parsed.fusedStyleProfile?.voiceStyleGuide?.punctuationStyle).toContain("快节奏悬疑")
  })

  it("import_book_analysis_artifacts validates schema and writes style/structure/characters atomically", async () => {
    mockLoadMetadata.mockResolvedValue(null)
    const bump = vi.fn()
    const raw = await handleImportBookAnalysisArtifacts(
      "/proj",
      {
        bookId: "ext-book-1",
        bookTitle: "外部精拆样本",
        styleProfile: {
          narrativeVoice: "第三人称限知",
          constitution: "短句快节拍",
          samples: ["“滚！”他冷笑挥袖。"],
        },
        characters: [{ name: "陆沉", category: "protagonist", importance: 9 }],
      },
      bump,
    )
    const parsed = JSON.parse(raw) as { ok: boolean; importedCharacterCount: number; writtenFiles: string[] }
    expect(parsed.ok).toBe(true)
    expect(parsed.importedCharacterCount).toBe(1)
    expect(parsed.writtenFiles).toContain("style-profile.json")
    expect(parsed.writtenFiles).toContain("style.md")
    expect(bump).toHaveBeenCalledTimes(1)
  })

  it("upsert_writing_style_preset saves preset under lock and optionally enables it", async () => {
    mockUpsertStyle.mockResolvedValue({
      id: "preset-1",
      name: "凌厉仙侠风",
      sourceBook: "融合样本",
    })
    mockLoadStyleStore.mockResolvedValue({
      version: 1,
      enabledStyleId: null,
      styles: [{ id: "preset-1", name: "凌厉仙侠风", sourceBook: "融合样本" }],
    })
    mockSetEnabledStyle.mockResolvedValue({
      version: 1,
      enabledStyleId: "preset-1",
      styles: [{ id: "preset-1", name: "凌厉仙侠风", sourceBook: "融合样本" }],
    })

    const raw = await handleUpsertWritingStylePreset("/proj", {
      name: "凌厉仙侠风",
      sourceBook: "融合样本",
      profile: {
        constitution: "动作先行，禁 AI 套话",
        voiceStyleGuide: "平均句长 16 字",
      },
      enable: true,
    })
    const parsed = JSON.parse(raw) as { ok: boolean; presetId: string; enabled: boolean }
    expect(parsed.ok).toBe(true)
    expect(parsed.presetId).toBe("preset-1")
    expect(parsed.enabled).toBe(true)
    expect(mockSetEnabledStyle).toHaveBeenCalledWith("/proj", "preset-1")
  })
})
