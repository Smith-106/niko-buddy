// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { FileNode } from "@/types/wiki"

const fsMocks = vi.hoisted(() => ({
  listDirectory: vi.fn(),
  readFile: vi.fn(),
}))

vi.mock("@/commands/fs", () => ({
  listDirectory: fsMocks.listDirectory,
  readFile: fsMocks.readFile,
}))

import {
  DEFAULT_MACRO_FATIGUE_WINDOW,
  MAX_COOLDOWN_BLACKLIST_ITEMS,
  analyzeMacroFatigue,
  formatMacroFatiguePromptDigest,
  inferEndingHookCategory,
  scanProjectMacroFatigue,
  type MacroFatigueChapterInput,
} from "./macro-fatigue-radar"

describe("macro-fatigue-radar", () => {
  beforeEach(() => {
    fsMocks.listDirectory.mockReset()
    fsMocks.readFile.mockReset()
  })

  it("returns clean low-risk report on empty chapter list", () => {
    const report = analyzeMacroFatigue([])
    expect(report.windowChapters).toBe(DEFAULT_MACRO_FATIGUE_WINDOW)
    expect(report.analyzedChapterCount).toBe(0)
    expect(report.chapterRange).toBeNull()
    expect(report.fatigueScore).toBe(0)
    expect(report.riskLevel).toBe("low")
    expect(report.phraseSpikes).toEqual([])
    expect(report.openingCliches).toEqual([])
    expect(report.cooldownBlacklist).toEqual([])
    expect(report.warnings).toEqual([])
    expect(formatMacroFatiguePromptDigest(report)).toBe("")
  })

  it("detects repeated props/metaphors (2-7 char CJK) and prunes subsumed fragments", () => {
    const variedContexts = [
      "清晨入肆，掌柜擦拭着黄铜算盘，灶台飘出老陈醋味。账房举起白玉律尺，核验册中三千九百二十户税粮，又拨响黄铜算盘。",
      "午后巡街，徒弟捧来黄铜算盘，厨房刚添老陈醋汁。主簿抽出白玉律尺，点名城南三千九百二十户丁口，顺手敲了黄铜算盘。",
      "暮色降临，商贾借走黄铜算盘，陶坛灌满老陈醋香。判官压下白玉律尺，重抄府衙三千九百二十户籍册，再算那黄铜算盘。",
      "子夜灯火，先生摸着黄铜算盘，碗底沾着老陈醋渍。长老亮出白玉律尺，清点境内三千九百二十户田亩，并拨动黄铜算盘。",
      "黎明微亮，管事收起黄铜算盘，廊下散发老陈醋气。师爷横持白玉律尺，复查辖内三千九百二十户供奉，轻拍着黄铜算盘。",
    ]
    const chapters: MacroFatigueChapterInput[] = variedContexts.map((text, idx) => ({
      chapterNumber: idx + 1,
      text,
      hookType: (idx + 1) % 2 === 0 ? "mystery_box" : "contrast_reveal",
    }))

    const report = analyzeMacroFatigue(chapters)
    expect(report.analyzedChapterCount).toBe(5)
    expect(report.chapterRange).toEqual([1, 5])

    const phrases = report.phraseSpikes.map((s) => s.phrase)
    expect(phrases).toContain("黄铜算盘")
    expect(phrases).toContain("白玉律尺")
    expect(phrases).toContain("老陈醋")
    expect(phrases).toContain("三千九百二十户")
    // Subsumed fragments should be pruned in favor of the full phrase
    expect(phrases).not.toContain("黄铜算")
    expect(phrases).not.toContain("铜算盘")

    const abacus = report.phraseSpikes.find((s) => s.phrase === "黄铜算盘")
    expect(abacus?.chaptersHit).toBe(5)
    expect(abacus?.consecutiveStreak).toBe(5)
    expect(abacus?.totalCount).toBe(10)
    expect(abacus?.densityPer10kChars).toBeGreaterThan(0)
    expect(abacus?.fatigueScore).toBeGreaterThan(50)

    expect(report.cooldownBlacklist.some((item) => item.term === "黄铜算盘")).toBe(true)
    expect(report.cooldownBlacklist.length).toBeLessThanOrEqual(MAX_COOLDOWN_BLACKLIST_ITEMS)
    expect(report.riskLevel).toBe("high")
  })

  it("enforces sliding window size and ignores chapters outside trailing window", () => {
    const chapters: MacroFatigueChapterInput[] = Array.from({ length: 10 }, (_, idx) => {
      const ch = idx + 1
      const oldProp = ch <= 5 ? "青铜古鼎被搬进正殿，青铜古鼎泛着幽光。" : "山风穿过松林，溪水拍打青石。"
      return {
        chapterNumber: ch,
        text: oldProp,
        hookType: ch % 2 === 0 ? "mystery_box" : "emotional_cliffhanger",
      }
    })

    const report = analyzeMacroFatigue(chapters, { windowChapters: 5 })
    expect(report.windowChapters).toBe(5)
    expect(report.analyzedChapterCount).toBe(5)
    expect(report.chapterRange).toEqual([6, 10])
    expect(report.phraseSpikes.some((s) => s.phrase === "青铜古鼎")).toBe(false)
  })

  it("detects sentence-opening templates, curated emotional-action cliches, and dynamic action clauses", () => {
    const chapters: MacroFatigueChapterInput[] = [11, 12, 13, 14].map((n) => ({
      chapterNumber: n,
      text: [
        "夜色沉沉，林青推开木门。",
        "林青瞳孔微缩，冷笑一声，指尖微顿。",
        "夜色沉沉，院外脚步声渐近。",
        "掌柜摩挲茶杯，沉默片刻，眉头一皱。",
      ].join("\n"),
      hookType: n % 2 === 0 ? "crisis_imminent" : "mystery_box",
    }))

    const report = analyzeMacroFatigue(chapters)
    const byPattern = new Map(report.openingCliches.map((c) => [c.pattern, c]))

    expect(byPattern.get("瞳孔微缩")?.category).toBe("emotional_action")
    expect(byPattern.get("冷笑一声")?.category).toBe("emotional_action")
    expect(byPattern.get("指尖微顿")?.category).toBe("emotional_action")
    expect(byPattern.get("夜色沉沉")?.category).toBe("sentence_opening")
    expect(byPattern.get("夜色沉沉")?.reuseRate).toBe(1)
    expect(byPattern.get("掌柜摩挲茶杯")?.category).toBe("action_clause")
  })

  it("infers ending hook categories accurately from the last 400 chars", () => {
    expect(
      inferEndingHookCategory("一切看似平静，众人刚松了口气，却不知窗外暗处有一双冰冷的眼正盯着他们。"),
    ).toBe("false_safety_uncanny")
    expect(
      inferEndingHookCategory("城门轰然炸裂，铁骑围堵四方，杀机骤然降临，已然逃无可逃。"),
    ).toBe("crisis_imminent")
    expect(
      inferEndingHookCategory("面具落地的那一刻，众人骇然失色——那位幕后黑手竟然是失踪十年的掌门师兄！"),
    ).toBe("contrast_reveal")
    expect(
      inferEndingHookCategory("密函上只留下一枚残缺符号，究竟是谁在十年前布下这盘棋？"),
    ).toBe("mystery_box")
    expect(
      inferEndingHookCategory("她眼眶泛红，哽咽着立下誓言，最终转身离去，只留下一声永别。"),
    ).toBe("emotional_cliffhanger")
    expect(inferEndingHookCategory("次日清晨，伙计照常扫地做饭，铺子开门迎客。")).toBe("other")
  })

  it("flags 3+ consecutive hook and payoff streaks and computes Shannon entropy", () => {
    const homogenous: MacroFatigueChapterInput[] = [1, 2, 3, 4, 5].map((n) => ({
      chapterNumber: n,
      text: `第${n}章正文推进，双方互相试探，城外杀机逼近，警报拉响。`,
      payoffArchetype: "face_slap",
    }))

    const monoReport = analyzeMacroFatigue(homogenous)
    expect(monoReport.hookAnalysis.streakType).toBe("crisis_imminent")
    expect(monoReport.hookAnalysis.streakCount).toBe(5)
    expect(monoReport.hookAnalysis.payoffStreakType).toBe("face_slap")
    expect(monoReport.hookAnalysis.payoffStreakCount).toBe(5)
    expect(monoReport.hookAnalysis.entropy).toBe(0)
    expect(monoReport.hookAnalysis.recentHooks.every((h) => h.inferred)).toBe(true)
    expect(monoReport.warnings.some((w) => w.includes("crisis_imminent"))).toBe(true)
    expect(monoReport.warnings.some((w) => w.includes("face_slap"))).toBe(true)
    expect(monoReport.warnings.some((w) => w.includes("Shannon 熵"))).toBe(true)

    const diverse: MacroFatigueChapterInput[] = [
      { chapterNumber: 1, text: "正文一。", hookType: "crisis_imminent", payoffArchetype: "loot" },
      { chapterNumber: 2, text: "正文二。", hookType: "mystery_box", payoffArchetype: "reveal" },
      { chapterNumber: 3, text: "正文三。", hookType: "contrast_reveal", payoffArchetype: "breakthrough" },
      { chapterNumber: 4, text: "正文四。", hookType: "emotional_cliffhanger", payoffArchetype: "alliance" },
    ]
    const diverseReport = analyzeMacroFatigue(diverse)
    expect(diverseReport.hookAnalysis.entropy).toBe(2)
    expect(diverseReport.hookAnalysis.streakCount).toBe(1)
    expect(diverseReport.riskLevel).toBe("low")
    expect(formatMacroFatiguePromptDigest(monoReport)).toContain("宏观疲劳雷达")
  })

  it("scans project wiki/chapters with chapterNumber cutoff and tolerates unreadable files", async () => {
    const tree: FileNode[] = [
      { name: "第001章.md", path: "/proj/wiki/chapters/第001章.md", is_dir: false },
      { name: "第002章.md", path: "/proj/wiki/chapters/第002章.md", is_dir: false },
      { name: "第003章.md", path: "/proj/wiki/chapters/第003章.md", is_dir: false },
      { name: "第004章.md", path: "/proj/wiki/chapters/第004章.md", is_dir: false },
      { name: "第005章.draft.md", path: "/proj/wiki/chapters/第005章.draft.md", is_dir: false },
    ]
    fsMocks.listDirectory.mockResolvedValueOnce(tree)
    fsMocks.readFile.mockImplementation(async (p: string) => {
      if (p.includes("001")) {
        return "---\nchapter_number: 1\nhook_type: mystery_box\npayoff_archetype: trade\n---\n朱砂印章落下，朱砂印章泛红。"
      }
      if (p.includes("002")) {
        return "---\nchapter_number: 2\nhook_type: mystery_box\npayoff_archetype: trade\n---\n朱砂印章再现，朱砂印章压住契纸。"
      }
      if (p.includes("003")) {
        return "---\nchapter_number: 3\nhook_type: mystery_box\npayoff_archetype: trade\n---\n他取出朱砂印章，朱砂印章敲击桌面。"
      }
      throw new Error("should not read chapter 4 when cutoff is 3")
    })

    const report = await scanProjectMacroFatigue("/proj", { chapterNumber: 3, windowChapters: 15 })
    expect(report.analyzedChapterCount).toBe(3)
    expect(report.chapterRange).toEqual([1, 3])
    expect(report.phraseSpikes.some((s) => s.phrase === "朱砂印章")).toBe(true)
    expect(report.hookAnalysis.streakType).toBe("mystery_box")
    expect(report.hookAnalysis.streakCount).toBe(3)
    expect(report.hookAnalysis.recentHooks.every((h) => !h.inferred)).toBe(true)
  })

  it("returns empty report gracefully when wiki/chapters directory cannot be read", async () => {
    fsMocks.listDirectory.mockRejectedValueOnce(new Error("ENOENT: no such directory"))
    const report = await scanProjectMacroFatigue("/missing-proj")
    expect(report.analyzedChapterCount).toBe(0)
    expect(report.riskLevel).toBe("low")
    expect(report.hookAnalysis.unclassifiedRatio).toBe(0)
  })

  it("Issue #111: prioritizes QM/chapters > wiki/chapters > chapters, excludes -draft.md/draft.md, and sorts numerically before window slicing", async () => {
    fsMocks.listDirectory.mockImplementation(async (dir: string): Promise<FileNode[]> => {
      if (dir === "/proj/QM/chapters") {
        return [
          { name: "chapter-10.md", path: "/proj/QM/chapters/chapter-10.md", is_dir: false },
          { name: "chapter-2.md", path: "/proj/QM/chapters/chapter-2.md", is_dir: false },
          { name: "chapter-12.md", path: "/proj/QM/chapters/chapter-12.md", is_dir: false },
          { name: "chapter-11.md", path: "/proj/QM/chapters/chapter-11.md", is_dir: false },
          { name: "chapter-12-draft.md", path: "/proj/QM/chapters/chapter-12-draft.md", is_dir: false },
          { name: "draft.md", path: "/proj/QM/chapters/draft.md", is_dir: false },
        ]
      }
      if (dir === "/proj/wiki/chapters") {
        return [
          { name: "chapter-10.md", path: "/proj/wiki/chapters/chapter-10.md", is_dir: false },
          { name: "chapter-1.md", path: "/proj/wiki/chapters/chapter-1.md", is_dir: false },
        ]
      }
      if (dir === "/proj/chapters") {
        return [
          { name: "chapter-3.md", path: "/proj/chapters/chapter-3.md", is_dir: false },
        ]
      }
      throw new Error(`ENOENT: ${dir}`)
    })

    fsMocks.readFile.mockImplementation(async (p: string) => {
      if (p === "/proj/QM/chapters/chapter-10.md") return "---\nhook_type: contrast_reveal\n---\n新铜灯微亮，新铜灯照案。"
      if (p === "/proj/QM/chapters/chapter-11.md") return "---\nhook_type: mystery_box\n---\n新铜灯摇曳，新铜灯映墙。"
      if (p === "/proj/QM/chapters/chapter-12.md") return "---\nhook_type: foreshadowing_seed\n---\n新铜灯未熄，新铜灯孤明。"
      if (p.includes("/wiki/chapters/chapter-10.md")) throw new Error("QM/chapters must win over wiki/chapters for ch10")
      if (p.includes("draft.md")) throw new Error("draft files must be excluded")
      throw new Error(`ENOENT: ${p}`)
    })

    const report = await scanProjectMacroFatigue("/proj", { windowChapters: 3 })
    expect(report.analyzedChapterCount).toBe(3)
    expect(report.chapterRange).toEqual([10, 12])
    expect(report.phraseSpikes.some((s) => s.phrase === "新铜灯")).toBe(true)
  })

  it("Issue #111: whitelists proper nouns from QM/wiki entities, character-states, entity-aliases, and ignoreTerms", async () => {
    fsMocks.listDirectory.mockImplementation(async (dir: string): Promise<FileNode[]> => {
      if (dir === "/proj/QM/chapters") {
        return [
          { name: "001.md", path: "/proj/QM/chapters/001.md", is_dir: false },
          { name: "002.md", path: "/proj/QM/chapters/002.md", is_dir: false },
          { name: "003.md", path: "/proj/QM/chapters/003.md", is_dir: false },
          { name: "004.md", path: "/proj/QM/chapters/004.md", is_dir: false },
        ]
      }
      if (dir === "/proj/QM/entities/characters") {
        return [{ name: "沈砚辞.md", path: "/proj/QM/entities/characters/沈砚辞.md", is_dir: false }]
      }
      if (dir === "/proj/wiki/entities/locations") {
        return [{ name: "loc-01.md", path: "/proj/wiki/entities/locations/loc-01.md", is_dir: false }]
      }
      if (dir === "/proj/wiki/entities/factions") {
        return [{ name: "户部清吏司.md", path: "/proj/wiki/entities/factions/户部清吏司.md", is_dir: false }]
      }
      throw new Error(`ENOENT: ${dir}`)
    })

    fsMocks.readFile.mockImplementation(async (p: string) => {
      if (p.startsWith("/proj/QM/chapters/")) {
        return [
          "沈砚辞步入江宁织造府，向户部清吏司呈递文书，又请顾明远核验。",
          "沈砚辞与顾大老爷在江宁织造府核查户部清吏司旧档，案上放着黄铜算盘与黄铜算盘，还有特制令牌。",
        ].join("\n")
      }
      if (p === "/proj/QM/entities/characters/沈砚辞.md") {
        return "---\ntitle: 沈砚辞\n---\n# 沈砚辞\n主簿。"
      }
      if (p === "/proj/wiki/entities/locations/loc-01.md") {
        return "---\ntitle: 江宁织造府\n---\n# 江宁织造府\n官署。"
      }
      if (p === "/proj/wiki/entities/factions/户部清吏司.md") {
        return "# 户部清吏司"
      }
      if (p === "/proj/.novel/character-states.json") {
        return JSON.stringify({ characters: [{ characterName: "顾明远" }] })
      }
      if (p === "/proj/.novel/entity-aliases.json") {
        return JSON.stringify({ version: 1, aliases: { 顾明远: ["顾大老爷"] } })
      }
      throw new Error(`ENOENT: ${p}`)
    })

    const report = await scanProjectMacroFatigue("/proj", { ignoreTerms: ["特制令牌"] })
    const spikePhrases = report.phraseSpikes.map((s) => s.phrase)
    const blacklistTerms = report.cooldownBlacklist.map((i) => i.term)

    // Proper nouns, slices, aliases, and explicit ignoreTerms must not appear
    for (const forbidden of ["沈砚辞", "沈砚", "砚辞", "江宁织造府", "户部清吏司", "顾明远", "顾大老爷", "特制令牌"]) {
      expect(spikePhrases).not.toContain(forbidden)
      expect(blacklistTerms).not.toContain(forbidden)
    }
    // Non-entity overused prop must still be detected
    expect(spikePhrases).toContain("黄铜算盘")
    expect(blacklistTerms).toContain("黄铜算盘")
  })

  it("Issue #111: widens ending hook window to 600 chars and classifies classical/ledger/dialogue/foreshadowing endings", () => {
    // Ledger/accounting reversal
    expect(
      inferEndingHookCategory("灯下核对旧册，三笔盐引银两竟与府库实存差出四百余两，落款私印更被人暗中调换。"),
    ).toBe("contrast_reveal")
    // Classical crisis / enforcement
    expect(
      inferEndingHookCategory("府衙差役拍门高呼，奉知府钧令限三日之内查封货栈，锁拿涉案主簿。"),
    ).toBe("crisis_imminent")
    // Classical foreshadowing / omen
    expect(
      inferEndingHookCategory("檐外乌云低垂，驿马踏碎青石，一纸调令自京师送达，真正的较量才刚刚开始。"),
    ).toBe("foreshadowing_seed")
    // Dialogue cliffhanger
    expect(
      inferEndingHookCategory("沈砚辞合上折子，抬眼望向堂下众人，缓声道：「诸位，明日卯时，本官亲自开仓验粮。」"),
    ).toBe("dialogue_cliffhanger")
    // Signal placed ~500 chars before the end (outside old 400-char window, inside new 600-char window)
    const padding = "窗外秋雨淅沥，石阶微湿，檐下铜铃随风轻晃，院中桂树落了满地碎黄。".repeat(14)
    expect(padding.length).toBeGreaterThan(420)
    expect(padding.length).toBeLessThan(560)
    expect(
      inferEndingHookCategory(`案上密函揭开了当年失踪之谜，真相令人骇然。${padding}`),
    ).toBe("contrast_reveal")
  })

  it("Issue #111: excludes 'other' from Shannon entropy denominator and reports unclassifiedRatio without false low-diversity alarms", () => {
    const mostlyOther: MacroFatigueChapterInput[] = [
      { chapterNumber: 1, text: "次日清晨，伙计照常扫地做饭，铺子开门迎客。" },
      { chapterNumber: 2, text: "午后集市照旧开张，街坊邻里买米沽酒。" },
      { chapterNumber: 3, text: "傍晚收摊清点铜钱，灶房炖了一锅萝卜汤。" },
      { chapterNumber: 4, text: "清晨雾散，船夫撑篙顺流而下，两岸稻田青绿。" },
      { chapterNumber: 5, text: "入夜门房添炭，庭院安静无声，各自安歇。" },
      { chapterNumber: 6, text: "三日后集市如常，账房按例抄写流水。" },
      { chapterNumber: 7, text: "他取出密函，究竟是谁留下的暗号？" },
      { chapterNumber: 8, text: "帐册核对之下，竟发现银两数目对不上，原是假账。" },
      { chapterNumber: 9, text: "城外铁骑逼近，杀机骤然降临。" },
      { chapterNumber: 10, text: "她眼眶泛红，转身离去，只留一声永别。" },
    ]
    const report = analyzeMacroFatigue(mostlyOther)
    expect(report.hookAnalysis.unclassifiedRatio).toBe(0.6)
    // Entropy over the 4 classified chapters (4 distinct categories) = log2(4) = 2
    expect(report.hookAnalysis.entropy).toBe(2)
    expect(report.warnings.some((w) => w.includes("Shannon 熵"))).toBe(false)

    // Even when 8/10 are "other" and only 2 are classified with the same type, do NOT false-alarm low diversity
    const sparseClassified: MacroFatigueChapterInput[] = [
      ...mostlyOther.slice(0, 8).map((c) => ({ ...c, hookType: "other" })),
      { chapterNumber: 9, text: "正文九。", hookType: "mystery_box" },
      { chapterNumber: 10, text: "正文十。", hookType: "mystery_box" },
    ]
    const sparseReport = analyzeMacroFatigue(sparseClassified)
    expect(sparseReport.hookAnalysis.unclassifiedRatio).toBe(0.8)
    expect(sparseReport.hookAnalysis.entropy).toBe(0)
    expect(sparseReport.warnings.some((w) => w.includes("Shannon 熵"))).toBe(false)
  })
})
