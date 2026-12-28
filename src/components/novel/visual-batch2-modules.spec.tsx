// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { renderToStaticMarkup } from "react-dom/server"
import type { DismantlingChapter, ExtractedCharacter } from "@/lib/novel/character"
import { canRenderCanvasCharts, escapeHtml } from "@/lib/visual-theme-palette"
import {
  BookAnalysisVisualOverview,
  deriveBookAnalysisVisualSeries,
} from "./book-analysis-visual-charts"

const sampleCharacters: ExtractedCharacter[] = [
  {
    id: "c1",
    name: "沈听寒",
    aliases: [],
    importance: 9.5,
    category: "protagonist",
    firstAppearance: 1,
    lastAppearance: 20,
    appearanceCount: 18,
    description: "主角",
    personality: "沉稳",
    speechStyle: "简洁",
    relationships: [],
    keyEvents: [],
  },
  {
    id: "c2",
    name: "谢玄冥",
    aliases: [],
    importance: 8.2,
    category: "antagonist",
    firstAppearance: 2,
    lastAppearance: 19,
    appearanceCount: 11,
    description: "反派",
    personality: "阴鸷",
    speechStyle: "冷峭",
    relationships: [],
    keyEvents: [],
  },
]

const sampleChapters: DismantlingChapter[] = [
  { id: "ch1", chapterNumber: 1, title: "雨夜赴约", content: "雨夜灯火长街青石板。".repeat(120), status: "done" },
  { id: "ch2", chapterNumber: 2, title: "秘阁截杀", content: "刀光闪过屋脊瓦片。".repeat(160), status: "pending" },
]

describe("Visual Batch 2 Modules", () => {
  afterEach(cleanup)

  it("derives book analysis character weights & chapter rhythm and stays SSR-safe", () => {
    const series = deriveBookAnalysisVisualSeries({
      characters: sampleCharacters,
      chapters: sampleChapters,
    })
    expect(series.topCharacters[0]?.name).toBe("沈听寒")
    expect(series.categoryCounts.protagonist).toBe(1)
    expect(series.categoryCounts.antagonist).toBe(1)
    expect(series.chapterRhythm).toHaveLength(2)
    expect(series.avgCharCount).toBeGreaterThan(1000)

    const ssrHtml = renderToStaticMarkup(
      <BookAnalysisVisualOverview
        characters={sampleCharacters}
        dismantlingChapters={sampleChapters}
        selectedCharacterId="c1"
      />,
    )
    expect(ssrHtml).toContain("核心角色戏份权重")
    expect(ssrHtml).toContain("拆书章节字数节奏")

    const onSelectCharacter = vi.fn()
    render(
      <BookAnalysisVisualOverview
        characters={sampleCharacters}
        dismantlingChapters={sampleChapters}
        selectedCharacterId="c1"
        onSelectCharacter={onSelectCharacter}
      />,
    )
    fireEvent.click(screen.getByTestId("book-analysis-weight-bar-c2"))
    expect(onSelectCharacter).toHaveBeenCalledWith("c2")
  })

  it("supports Issue #56 structureProfile metrics, >30-chapter pagination, and Golden Three summary card", () => {
    const manyBeats = Array.from({ length: 45 }, (_, idx) => ({
      chapterNumber: idx + 1,
      chapterId: `ch-${idx + 1}`,
      title: `第${idx + 1}章`,
      charCount: 3000 + (idx % 5) * 200,
      dialogueRatio: 0.35,
      conflict: "冲突",
      infoGap: "信息差",
      payoffType: (idx % 3 === 0 ? "face_slap" : "none") as "face_slap" | "none",
      tensionScore: 6 + (idx % 4),
      hookType: (idx % 2 === 0 ? "crisis_imminent" : "mystery_seed") as "crisis_imminent" | "mystery_seed",
      hookExcerpt: "危机逼近！",
    }))
    const structureProfile = {
      schemaVersion: 1 as const,
      generatedAt: 1,
      analyzedChapterRange: { start: 1, end: 45 },
      goldenThree: {
        firstConflictCharOffset: 95,
        protagonistDilemmaChapter: 1,
        goldfingerOrHookChapter: 2,
        firstPayoffChapter: 3,
        openingRetentionSummary: "开局 95 字抛冲突，前 3 章快速兑现首轮反转。",
        openingHooks: [],
      },
      chapterBeats: manyBeats,
      hookCounts: {
        crisis_imminent: 23,
        info_gap_reveal: 0,
        faction_pressure: 0,
        emotional_break: 0,
        profit_reversal: 0,
        mystery_seed: 22,
        other: 0,
      },
      payoffCounts: {
        face_slap: 15,
        upgrade: 0,
        harvest: 0,
        reversal: 0,
        comedy: 0,
        angst: 0,
        mystery_reveal: 0,
        none: 30,
      },
      worldviewGoldfinger: {
        highConceptPitch: "高压职场修仙逆袭",
        goldfingerCoreRule: "推演代价机制",
        costOrCooldown: "消耗寿元",
        upgradeLoop: "任务→筹码→跃迁",
        volumeArcPattern: "每卷30章大高潮",
      },
      desensitizedTemplate: {
        schemaVersion: 1 as const,
        generatedAt: 1,
        openingBeatPattern: [],
        chapterMicroBeatCycle: [],
        volumeArcTemplate: "",
        hookDistributionGuide: "",
        antiPlagiarismNotice: "严禁抄袭",
      },
      llmEnhanced: false,
    }

    const page2 = deriveBookAnalysisVisualSeries({
      structureProfile,
      maxChapters: 30,
      chapterOffset: 30,
    })
    expect(page2.totalChapters).toBe(45)
    expect(page2.chapterRhythm).toHaveLength(15)
    expect(page2.chapterRhythm[0]?.chapterNumber).toBe(31)
    expect(page2.hasStructureMetrics).toBe(true)
    expect(page2.avgTension).toBeGreaterThan(6)

    render(
      <BookAnalysisVisualOverview
        characters={sampleCharacters}
        structureProfile={structureProfile}
      />,
    )
    expect(screen.getByTestId("book-analysis-golden-three-card")).toBeTruthy()
    expect(screen.getByTestId("book-analysis-metric-tension")).toBeTruthy()
    expect(screen.getByTestId("book-analysis-range-page-1")).toBeTruthy()
    fireEvent.click(screen.getByTestId("book-analysis-metric-tension"))
    fireEvent.click(screen.getByTestId("book-analysis-range-page-1"))
    expect(screen.getByText(/共 15 章/)).toBeTruthy()
  })

  it("escapes untrusted HTML for tooltips and detects canvas chart availability", () => {
    expect(escapeHtml(`<img src=x onerror="alert('xss')">&`)).toBe(
      "&lt;img src=x onerror=&quot;alert(&#39;xss&#39;)&quot;&gt;&amp;",
    )
    expect(canRenderCanvasCharts()).toBe(false)
  })
})
