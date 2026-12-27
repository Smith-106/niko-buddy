// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"

const mockReadFile = vi.fn()
const mockWriteFileAtomic = vi.fn()
const mockLoadChapterList = vi.fn()
const mockLoadMetadata = vi.fn()

vi.mock("@/commands/fs", () => ({
  readFile: (...args: unknown[]) => mockReadFile(...args),
  writeFileAtomic: (...args: unknown[]) => mockWriteFileAtomic(...args),
}))

vi.mock("./analysis-engine", () => ({
  loadChapterList: (...args: unknown[]) => mockLoadChapterList(...args),
  loadMetadata: (...args: unknown[]) => mockLoadMetadata(...args),
}))

import {
  analyzeBookStructure,
  analyzeChapterMicroRhythmDeterministic,
  analyzeGoldenThreeDeterministic,
  buildStructureTemplatePromptBlock,
  loadStructureProfile,
  structureProfileToMarkdown,
} from "./story-structure-engine"
import {
  buildDesensitizedStructureTemplate,
  parseStoryStructureLlmResult,
  sanitizeTextRemovingSourceTerms,
} from "./story-structure-prompts"

describe("story-structure-engine (Issue #56)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockWriteFileAtomic.mockResolvedValue(undefined)
  })

  it("extracts deterministic micro-rhythm with tension, dialogue ratio, payoff and hook", () => {
    const body = [
      "---\ntitle: 第一章\n---\n",
      "“滚出陆家！你这种废材不配留在这里！”管事冷笑逼迫。",
      "陆尘握紧拳头，突然脑海中响起系统提示音，灵气暴涨，当场突破炼气三层！",
      "围观众人目瞪口呆，脸色惨白。就在此时，门外杀机骤起，黑衣追兵已经破门而入！",
    ].join("\n")

    const beat = analyzeChapterMicroRhythmDeterministic(1, "退婚风波", body, "ch-001")
    expect(beat.chapterNumber).toBe(1)
    expect(beat.chapterId).toBe("ch-001")
    expect(beat.charCount).toBeGreaterThan(60)
    expect(beat.dialogueRatio).toBeGreaterThan(0.1)
    expect(beat.payoffType).toBe("face_slap")
    expect(beat.hookType).toBe("crisis_imminent")
    expect(beat.tensionScore).toBeGreaterThanOrEqual(7)
  })

  it("computes Golden Three funnel offsets accurately", () => {
    const ch1 = "清晨薄雾散去，长街平静。忽然一纸休书甩到脸上，退婚的羞辱令全场哗然。"
    const ch2 = "夜半孤灯下，古镜微微震动，觉醒出推演面板，彻底改写命运。"
    const ch3 = "次日大比之上，他一拳震碎石碑，全场震惊打脸，对手脸色惨白！谁知暗处黑影究竟是谁？"

    const items = [
      { chapterNumber: 1, body: ch1, beat: analyzeChapterMicroRhythmDeterministic(1, "退婚", ch1) },
      { chapterNumber: 2, body: ch2, beat: analyzeChapterMicroRhythmDeterministic(2, "古镜", ch2) },
      { chapterNumber: 3, body: ch3, beat: analyzeChapterMicroRhythmDeterministic(3, "大比", ch3) },
    ]
    const g3 = analyzeGoldenThreeDeterministic(items)
    expect(g3.firstConflictCharOffset).toBeGreaterThan(0)
    expect(g3.firstConflictCharOffset).toBeLessThan(30)
    expect(g3.protagonistDilemmaChapter).toBe(1)
    expect(g3.goldfingerOrHookChapter).toBe(2)
    expect(g3.firstPayoffChapter).toBe(1)
    expect(g3.openingHooks).toHaveLength(3)
    expect(g3.openingHooks[2]?.hookType).toBe("mystery_seed")
  })

  it("sanitizes source book names and sensitive character terms in desensitized template", () => {
    const cleaned = sanitizeTextRemovingSourceTerms("《苍穹破》主角萧炎触发退婚危机", ["苍穹破", "萧炎"])
    expect(cleaned).not.toContain("苍穹破")
    expect(cleaned).not.toContain("萧炎")
    expect(cleaned).toContain("触发退婚危机")

    const template = buildDesensitizedStructureTemplate(
      {
        goldenThree: {
          firstConflictCharOffset: 120,
          protagonistDilemmaChapter: 1,
          goldfingerOrHookChapter: 2,
          firstPayoffChapter: 3,
          openingRetentionSummary: "《苍穹破》中萧炎开局遭遇退婚危机",
          openingHooks: [],
        },
        chapterBeats: [
          analyzeChapterMicroRhythmDeterministic(1, "一", "退婚打脸！危机逼近！"),
          analyzeChapterMicroRhythmDeterministic(2, "二", "系统突破！真相竟然是！"),
        ],
        hookCounts: {
          crisis_imminent: 1,
          info_gap_reveal: 1,
          faction_pressure: 0,
          emotional_break: 0,
          profit_reversal: 0,
          mystery_seed: 0,
          other: 0,
        },
        payoffCounts: {
          face_slap: 1,
          upgrade: 1,
          harvest: 0,
          reversal: 0,
          comedy: 0,
          angst: 0,
          mystery_reveal: 0,
          none: 0,
        },
        worldviewGoldfinger: {
          highConceptPitch: "萧炎借异火逆袭",
          goldfingerCoreRule: "吞噬异火升级",
          costOrCooldown: "有反噬",
          upgradeLoop: "萧炎越级打怪",
          volumeArcPattern: "每卷30章大比",
        },
      },
      ["苍穹破", "萧炎"],
    )

    const block = buildStructureTemplatePromptBlock(template)
    expect(block).not.toContain("苍穹破")
    expect(block).not.toContain("萧炎")
    expect(block).toContain("严禁")
  })

  it("parses valid LLM JSON enhancement and rejects malformed payloads safely", () => {
    const valid = parseStoryStructureLlmResult(
      JSON.stringify({
        goldenThree: { firstConflictCharOffset: 80, openingRetentionSummary: "紧凑三章开篇" },
        worldviewGoldfinger: { highConceptPitch: "高压宗门求生" },
        chapterAnnotations: [{ chapterNumber: 1, conflict: "生死逼迫", tensionScore: 9.2, hookType: "crisis_imminent" }],
      }),
    )
    expect(valid?.goldenThree?.firstConflictCharOffset).toBe(80)
    expect(valid?.chapterAnnotations?.[0]?.tensionScore).toBe(9.2)
    expect(parseStoryStructureLlmResult("not json at all")).toBeNull()
  })

  it("runs end-to-end deterministic analyzeBookStructure, persists JSON+Markdown, and reloads via loadStructureProfile", async () => {
    mockLoadMetadata.mockResolvedValue({ title: "青云问道", totalChapters: 3, totalWords: 3000 })
    mockLoadChapterList.mockResolvedValue([
      { chapterId: "ch-1", order: 1, title: "第一章 危机" },
      { chapterId: "ch-2", order: 2, title: "第二章 奇遇" },
      { chapterId: "ch-3", order: 3, title: "第三章 逆转" },
    ])
    mockReadFile.mockImplementation(async (p: string) => {
      if (p.includes("ch-1")) return "逼迫羞辱，退婚风波爆发！“给我滚！”追兵逼近！"
      if (p.includes("ch-2")) return "古玉佩觉醒系统面板，灵石暴涨，收获满满！密信上赫然写着真相！"
      if (p.includes("ch-3")) return "当众打脸反转，对手目瞪口呆，突破圆满！宗主突然驾临！"
      if (p.includes("structure-profile.json")) {
        const lastJsonCall = mockWriteFileAtomic.mock.calls.find(([fp]) => String(fp).endsWith("structure-profile.json"))
        return String(lastJsonCall?.[1] ?? "")
      }
      throw new Error("not found")
    })

    const profile = await analyzeBookStructure("/tmp/book-1", { sensitiveTerms: ["青云宗"] })
    expect(profile.schemaVersion).toBe(1)
    expect(profile.llmEnhanced).toBe(false)
    expect(profile.chapterBeats).toHaveLength(3)
    expect(profile.analyzedChapterRange).toEqual({ start: 1, end: 3 })
    expect(mockWriteFileAtomic).toHaveBeenCalledTimes(2)

    const md = structureProfileToMarkdown(profile, "青云问道")
    expect(md).toContain("黄金三章与开篇留存漏斗")
    expect(md).toContain("脱敏通用结构模板")

    const reloaded = await loadStructureProfile("/tmp/book-1")
    expect(reloaded?.chapterBeats).toHaveLength(3)
  })
})
