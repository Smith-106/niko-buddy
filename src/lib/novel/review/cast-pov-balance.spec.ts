// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"

const mockReadFile = vi.fn<(path: string) => Promise<string>>()
const mockDiscoverProjectChapterFiles = vi.fn()

vi.mock("@/commands/fs", () => ({
  readFile: (path: string) => mockReadFile(path),
}))

vi.mock("../planning/chapter-dir-discovery", async () => {
  const actual = await vi.importActual<typeof import("../planning/chapter-dir-discovery")>(
    "../planning/chapter-dir-discovery",
  )
  return {
    ...actual,
    discoverProjectChapterFiles: (...args: unknown[]) => mockDiscoverProjectChapterFiles(...args),
  }
})

import {
  CAST_BALANCE_WINDOW_OPTIONS,
  analyzeCastScreentimeBalance,
  detectBasicSameScenePovSwitches,
  detectColdBenchCharacters,
  loadProjectCastChapters,
  type CastBalanceChapterInput,
} from "./cast-pov-balance"

const makeChapters = (count: number, buildText: (n: number) => string): CastBalanceChapterInput[] =>
  Array.from({ length: count }, (_, i) => ({ chapterNumber: i + 1, title: `第${i + 1}章`, text: buildText(i + 1) }))

describe("cast-pov-balance — 5/10/20 章滑动窗口戏份均衡", () => {
  it("严格支持 5/10/20 章滑窗边界并随窗口变化准确重算主角出场率与占比", () => {
    expect(CAST_BALANCE_WINDOW_OPTIONS).toEqual([5, 10, 20])
    const chapters = makeChapters(22, (n) =>
      n <= 17 ? "林昭推开木门，林昭审视账册。苏青站在门外。" : "苏青独自盘点军粮，苏青与周平商议夜巡路线。",
    )
    const opts = { protagonists: ["林昭"], supportingCast: ["苏青", "周平"] }

    const w5 = analyzeCastScreentimeBalance(chapters, { ...opts, windowChapters: 5 })
    expect(w5.chapterRange).toEqual([18, 22])
    expect(w5.protagonistAppearanceRate).toBe(0)
    expect(w5.longestProtagonistGap).toBe(5)
    expect(w5.alerts.map((a) => a.kind)).toEqual(expect.arrayContaining(["protagonist_underexposed", "protagonist_gap_streak"]))

    const w10 = analyzeCastScreentimeBalance(chapters, { ...opts, windowChapters: 10 })
    expect(w10.chapterRange).toEqual([13, 22])
    expect(w10.protagonistAppearanceRate).toBe(0.5)

    const w20 = analyzeCastScreentimeBalance(chapters, { ...opts, windowChapters: 20 })
    expect(w20.chapterRange).toEqual([3, 22])
    expect(w20.protagonistAppearanceRate).toBe(0.75)
    expect(w20.members.find((m) => m.canonicalName === "林昭")?.lastSeenChapter).toBe(17)
  })

  it("支持别名归一与最长匹配防重叠重复计数", () => {
    const chapters: CastBalanceChapterInput[] = [
      { chapterNumber: 1, text: "沈砚辞端起茶盏，砚辞微笑不语。沈大人转身望向顾清欢。" },
      { chapterNumber: 2, text: "沈大人与清欢并肩走过长街。" },
    ]
    const report = analyzeCastScreentimeBalance(chapters, {
      windowChapters: 5, protagonists: ["沈砚辞"], supportingCast: ["顾清欢"],
      entityAliases: { 沈砚辞: ["砚辞", "沈大人"], 顾清欢: ["清欢"] },
    })
    expect(report.members.find((m) => m.canonicalName === "沈砚辞")?.mentionCount).toBe(4)
    expect(report.members.find((m) => m.canonicalName === "顾清欢")?.mentionCount).toBe(2)
    expect(report.protagonistMentionShare).toBeCloseTo(4 / 6, 3)
  })

  it("主角占比过高触发 protagonist_monopoly，且全部告警均为 P2 不覆盖 Consistency P0", () => {
    const chapters = makeChapters(5, () => "林昭挥剑，林昭跃上屋檐，林昭斩断铁链，林昭冷眼扫视四周，林昭收剑入鞘，林昭转身离开。周平只在远处闪过一眼。")
    const report = analyzeCastScreentimeBalance(chapters, {
      windowChapters: 5, protagonists: ["林昭"], supportingCast: ["周平"], maxProtagonistShare: 0.8,
    })
    expect(report.gatePolicy).toEqual({ priority: "P2", overridesConsistencyP0: false })
    expect(report.alerts.some((a) => a.kind === "protagonist_monopoly")).toBe(true)
    for (const alert of report.alerts) {
      expect(alert.priority).toBe("P2")
      expect(alert.blocksConsistencyGate).toBe(false)
    }
  })

  it("空章节列表返回零态报告且不抛错", () => {
    const report = analyzeCastScreentimeBalance([], { windowChapters: 10 })
    expect(report.analyzedChapterCount).toBe(0)
    expect(report.chapterRange).toBeNull()
    expect(report.gatePolicy.overridesConsistencyP0).toBe(false)
  })
})

describe("cast-pov-balance — 核心配角冷宫连续缺席告警", () => {
  it("按阈值分级输出 warning / critical 冷宫告警并归一别名", () => {
    const chapters = makeChapters(12, (n) =>
      n === 1 ? "林昭与顾清欢在酒楼碰面，老陆在门外放哨。" : n === 6 ? "林昭与清欢短暂联络。" : "林昭独行入京。",
    )
    const report = detectColdBenchCharacters(chapters, {
      protagonists: ["林昭"], supportingCast: ["顾清欢", "老陆", "谢无声"],
      entityAliases: { 顾清欢: ["清欢"] }, thresholdChapters: 5, severeThresholdChapters: 10,
    })
    expect(report.gatePolicy).toEqual({ priority: "P2", overridesConsistencyP0: false })
    expect(report.alerts.find((a) => a.characterName === "谢无声")).toMatchObject({ neverAppeared: true, absentChapters: 12, severity: "critical", priority: "P2", blocksConsistencyGate: false })
    expect(report.alerts.find((a) => a.characterName === "老陆")).toMatchObject({ lastSeenChapter: 1, absentChapters: 11, severity: "critical" })
    expect(report.alerts.find((a) => a.characterName === "顾清欢")).toMatchObject({ lastSeenChapter: 6, absentChapters: 6, severity: "warning" })
  })

  it("所有配角均近期出场时不触发冷宫告警", () => {
    const report = detectColdBenchCharacters(makeChapters(6, () => "林昭与顾清欢同行。"), {
      protagonists: ["林昭"], supportingCast: ["顾清欢"], thresholdChapters: 5,
    })
    expect(report.alerts).toHaveLength(0)
  })
})

describe("cast-pov-balance — 基础同场景 POV 跳切扫描（与 #199 心理动词严格分离）", () => {
  it("检测同场景无分场分隔符下的显式视角标签切换", () => {
    const report = detectBasicSameScenePovSwitches(
      [{ chapterNumber: 3, text: "---\nchapter_number: 3\n---\n【林昭视角】\n林昭推开密室石门。\n【苏青视角】\n苏青在阁楼窗边举起望远镜。" }],
      { protagonists: ["林昭", "苏青"] },
    )
    expect(report.switchCount).toBe(1)
    expect(report.findings[0]).toMatchObject({
      chapterNumber: 3, sceneIndex: 1, lineNumber: 6, fromCharacter: "林昭", toCharacter: "苏青",
      kind: "explicit_pov_marker", priority: "P2", blocksConsistencyGate: false,
    })
  })

  it("存在显式分场分隔符（***）时正常切场不误报", () => {
    const report = detectBasicSameScenePovSwitches(
      [{ chapterNumber: 4, text: "【林昭视角】\n林昭翻过宫墙。\n***\n【苏青视角】\n苏青拆开密函。" }],
      { protagonists: ["林昭", "苏青"] },
    )
    expect(report.totalScenesScanned).toBe(2)
    expect(report.switchCount).toBe(0)
  })

  it("检测同场景内多主角连续段落主语锚点跳切，并忽略引号对话提及", () => {
    const text = [
      "林昭快步穿过长廊，手里紧握铁牌。",
      "林昭敲响书房木门，听见里头传来脚步声。",
      "“苏青早就走了。”门童压低声音提醒。",
      "苏青从后巷翻墙而出，顺着瓦檐滑向河岸。",
      "苏青解开缆绳，撑篙将乌篷船推入夜雾。",
    ].join("\n")
    const report = detectBasicSameScenePovSwitches([{ chapterNumber: 5, text }], { protagonists: ["林昭", "苏青"] })
    expect(report.switchCount).toBe(1)
    expect(report.findings[0]).toMatchObject({
      chapterNumber: 5, sceneIndex: 1, lineNumber: 4, fromCharacter: "林昭", toCharacter: "苏青",
      kind: "same_scene_anchor_shift", priority: "P2", blocksConsistencyGate: false,
    })
  })

  it("不越界执行 #199 单场景心理动词越权检测", () => {
    const text = ["林昭坐在桌前翻看卷宗。", "林昭抬起头看向对面沉默的苏青。", "对苏青而言，此刻暗自盘算的旧账还未算清。", "林昭合上卷宗，起身离去。"].join("\n")
    const report = detectBasicSameScenePovSwitches([{ chapterNumber: 6, text }], { protagonists: ["林昭", "苏青"] })
    expect(report.switchCount).toBe(0)
  })
})

describe("Issue #209-9 & #208-11 — 全书有界并发加载、frontmatter 行号偏移与切窗缓存", () => {
  beforeEach(() => {
    mockReadFile.mockReset()
    mockDiscoverProjectChapterFiles.mockReset()
  })

  it("loadProjectCastChapters 默认不硬截断 20/60 章，支持 125 章全书有界并发读盘并保留显式上限", async () => {
    const discovered = Array.from({ length: 125 }, (_, i) => ({
      path: `/proj/chapters/ch_${String(i + 1).padStart(3, "0")}.md`,
      byName: i + 1,
    }))
    mockDiscoverProjectChapterFiles.mockResolvedValue(discovered)

    let activeReads = 0
    let maxConcurrentReads = 0
    mockReadFile.mockImplementation(async (path: string) => {
      activeReads += 1
      maxConcurrentReads = Math.max(maxConcurrentReads, activeReads)
      await new Promise((resolve) => setTimeout(resolve, 1))
      activeReads -= 1
      const num = Number.parseInt(path.match(/ch_(\d+)/)?.[1] ?? "0", 10)
      return `---\nchapter_number: ${num}\ntitle: 第${num}章\npov: 林昭\n---\n林昭走过第${num}章长街。`
    })

    const fullLoaded = await loadProjectCastChapters("/proj")
    expect(fullLoaded.chapters).toHaveLength(125)
    expect(fullLoaded.chapters[0]?.chapterNumber).toBe(1)
    expect(fullLoaded.chapters[124]?.chapterNumber).toBe(125)
    expect(fullLoaded.discoveredProtagonists).toEqual(["林昭"])
    expect(maxConcurrentReads).toBeGreaterThan(1)
    expect(maxConcurrentReads).toBeLessThanOrEqual(10)

    const limitedLoaded = await loadProjectCastChapters("/proj", 20)
    expect(limitedLoaded.chapters).toHaveLength(20)
    expect(limitedLoaded.chapters[0]?.chapterNumber).toBe(106)
    expect(limitedLoaded.chapters[19]?.chapterNumber).toBe(125)
  })

  it("loadProjectCastChapters 精确记录 frontmatter 行号偏移，确保 POV 跳切报告原文 1-based 行号", async () => {
    mockDiscoverProjectChapterFiles.mockResolvedValue([
      { path: "/proj/chapters/ch_003.md", byName: 3 },
    ])
    mockReadFile.mockResolvedValueOnce(
      [
        "---",
        "chapter_number: 3",
        "title: 密室对峙",
        "pov: 林昭",
        "---",
        "",
        "【林昭视角】",
        "林昭推开密室石门。",
        "【苏青视角】",
        "苏青在阁楼窗边举起望远镜。",
      ].join("\n"),
    )

    const loaded = await loadProjectCastChapters("/proj")
    expect(loaded.chapters).toHaveLength(1)
    expect(loaded.chapters[0]?.lineNumberOffset).toBeGreaterThanOrEqual(5)

    const report = detectBasicSameScenePovSwitches(loaded.chapters, {
      protagonists: ["林昭", "苏青"],
    })
    expect(report.switchCount).toBe(1)
    // 原文第 9 行就是【苏青视角】
    expect(report.findings[0]?.lineNumber).toBe(9)
  })

  it("长篇 125 章连续切换 5/10/20 窗复用单章计数缓存并保持统计结果完全一致", () => {
    const chapters = makeChapters(125, (n) =>
      n % 3 === 0 ? `第${n}章：苏青独行在雪夜。` : `第${n}章：林昭拔剑破阵，周平策应。`,
    )
    const opts = { protagonists: ["林昭"], supportingCast: ["苏青", "周平"] }
    const w5 = analyzeCastScreentimeBalance(chapters, { ...opts, windowChapters: 5 })
    const w10 = analyzeCastScreentimeBalance(chapters, { ...opts, windowChapters: 10 })
    const w20 = analyzeCastScreentimeBalance(chapters, { ...opts, windowChapters: 20 })
    const w5Again = analyzeCastScreentimeBalance(chapters, { ...opts, windowChapters: 5 })

    expect(w5.chapterRange).toEqual([121, 125])
    expect(w10.chapterRange).toEqual([116, 125])
    expect(w20.chapterRange).toEqual([106, 125])
    expect(w5Again).toEqual(w5)
  })
})
