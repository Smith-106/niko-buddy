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

  it("#206.4 黄金回归：商业男频（缺省 / xuanhuan / 商业男频）与原逻辑逐字节一致", () => {
    const body = [
      "“滚出陆家！你这种废材不配留在这里！”管事冷笑逼迫。",
      "陆尘握紧拳头，突然脑海中响起系统提示音，灵气暴涨，当场突破炼气三层！",
      "围观众人目瞪口呆，脸色惨白。就在此时，门外杀机骤起，黑衣追兵已经破门而入！",
    ].join("\n")

    const defaultBeat = analyzeChapterMicroRhythmDeterministic(1, "退婚风波", body, "ch-001")
    const xuanhuanBeat = analyzeChapterMicroRhythmDeterministic(1, "退婚风波", body, "ch-001", { genre: "xuanhuan" })
    const maleCommercialBeat = analyzeChapterMicroRhythmDeterministic(1, "退婚风波", body, "ch-001", { genre: "商业男频" })

    expect(JSON.stringify(xuanhuanBeat)).toBe(JSON.stringify(defaultBeat))
    expect(JSON.stringify(maleCommercialBeat)).toBe(JSON.stringify(defaultBeat))

    const items = [{ chapterNumber: 1, body, beat: defaultBeat }]
    const defaultG3 = analyzeGoldenThreeDeterministic(items)
    const xuanhuanG3 = analyzeGoldenThreeDeterministic(items, { genre: "xuanhuan" })
    expect(JSON.stringify(xuanhuanG3)).toBe(JSON.stringify(defaultG3))
  })

  it("#206.4 多体裁词包切换：推理 / 言情 / 严肃文学按 GenreProfile.structureCues 精准识别", () => {
    // 1. 推理词包：命案/密室/物证/不在场证明被推翻/尸检报告
    const mysteryBody = [
      "深夜老宅发生密室命案，所有嫌疑人的不在场证明看似天衣无缝。",
      "法医在门锁缝隙提取出关键物证，经过推演，凶手的不在场证明被推翻，真相大白。",
      "法医助理脸色一变，递来最新的尸检报告。",
    ].join("\n")
    const mysteryBeat = analyzeChapterMicroRhythmDeterministic(1, "密室", mysteryBody, "m-1", { genre: "mystery" })
    expect(mysteryBeat.conflict).toContain("密室")
    expect(mysteryBeat.payoffType).toBe("mystery_reveal")
    expect(mysteryBeat.hookType).toBe("info_gap_reveal")
    const mysteryG3 = analyzeGoldenThreeDeterministic(
      [{ chapterNumber: 1, body: mysteryBody, beat: mysteryBeat }],
      { genre: "推理" },
    )
    expect(mysteryG3.goldfingerOrHookChapter).toBe(1)

    // 2. 言情词包：冷落/嫁妆/心意相通/和离
    const romanceBody = [
      "婚后第三年，他依旧冷落她，府中管事克扣她的嫁妆。",
      "待误会解开，两人终于心意相通，他当众替她撑腰护短。",
      "可次日清晨，她却递上一纸和离书，转身离开。",
    ].join("\n")
    const romanceBeat = analyzeChapterMicroRhythmDeterministic(1, "和离", romanceBody, "r-1", { genre: "言情" })
    expect(romanceBeat.conflict).toContain("冷落")
    expect(romanceBeat.payoffType).toBe("harvest")
    expect(romanceBeat.hookType).toBe("emotional_break")

    // 3. 严肃文学词包：流亡/旧物/家书/苍凉/背影
    const literaryBody = [
      "战乱后的流亡路上，祖宅早已坍塌，老人怀里只揣着几封泛黄的家书。",
      "回望满目苍凉的渡口，旧日体面悉数幻灭。",
      "雪落无声，他看着船头的背影一点点隐入灰雾。",
    ].join("\n")
    const literaryBeat = analyzeChapterMicroRhythmDeterministic(1, "渡口", literaryBody, "l-1", { genre: "严肃文学" })
    expect(literaryBeat.conflict).toContain("战乱")
    expect(literaryBeat.payoffType).toBe("angst")
    expect(literaryBeat.hookType).toBe("emotional_break")
    // 商业男频默认词包无法识别严肃文学专属“战乱/流亡/家书/苍凉/背影”
    const maleFallbackOnLiterary = analyzeChapterMicroRhythmDeterministic(1, "渡口", literaryBody, "l-1")
    expect(maleFallbackOnLiterary.payoffType).toBe("none")
    expect(maleFallbackOnLiterary.hookType).toBe("other")
  })
})
