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
  })
})
