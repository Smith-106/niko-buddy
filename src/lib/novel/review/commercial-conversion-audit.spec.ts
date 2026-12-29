// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ChapterSummariesStore } from "../chapter/chapter-summaries"
import type { EmotionalArcStore } from "../planning/emotional-arcs"
import type { DiscoveredChapterFile } from "../planning/chapter-dir-discovery"

const hoisted = vi.hoisted(() => ({
  readFile: vi.fn<(path: string) => Promise<string>>(),
  discoverProjectChapterFiles: vi.fn<
    (projectPath: string, logScope: string) => Promise<DiscoveredChapterFile[]>
  >(),
  loadChapterSummaries: vi.fn<(projectPath: string) => Promise<ChapterSummariesStore>>(),
  loadEmotionalArcs: vi.fn<(projectPath: string) => Promise<EmotionalArcStore>>(),
}))

vi.mock("@/commands/fs", () => ({
  readFile: hoisted.readFile,
}))

vi.mock("../planning/chapter-dir-discovery", () => ({
  discoverProjectChapterFiles: hoisted.discoverProjectChapterFiles,
}))

vi.mock("../chapter/chapter-summaries", () => ({
  loadChapterSummaries: hoisted.loadChapterSummaries,
}))

vi.mock("../character", () => ({
  loadEmotionalArcs: hoisted.loadEmotionalArcs,
}))

import { auditCommercialConversion } from "./commercial-conversion-audit"

const PROJECT = "E:/CommercialBook"

function makeLongBody(seed: string, repeat = 120): string {
  return `---\ntitle: 测试章\n---\n${seed.repeat(repeat)}`
}

describe("commercial-conversion-audit", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    hoisted.discoverProjectChapterFiles.mockResolvedValue([])
    hoisted.loadChapterSummaries.mockResolvedValue({ entries: [], lastUpdated: "" })
    hoisted.loadEmotionalArcs.mockResolvedValue({ beats: [], lastUpdated: "" })
    hoisted.readFile.mockResolvedValue("")
  })

  it("scores strong golden 3 chapters and healthy tomato pacing as pass", async () => {
    const files: DiscoveredChapterFile[] = [1, 2, 3].map((n) => ({
      name: `第${n}章.md`,
      path: `${PROJECT}/QM/chapters/第${n}章.md`,
      dirPriority: 0,
      byName: n,
    }))
    hoisted.discoverProjectChapterFiles.mockResolvedValue(files)
    hoisted.readFile.mockImplementation(async (path: string) => {
      if (path.includes("第1章")) {
        return makeLongBody("林渊遭到族老刁难，危机骤起，众人围杀逼迫。") + "\n就在此时，黑影猛然推开门冷笑道：「死局已成，你拿什么翻盘？」"
      }
      if (path.includes("第2章")) {
        return makeLongBody("林渊布下陷阱反击，暗中查明真相。") + "\n下一瞬，林渊反杀得手震慑全场，众人惊骇问道：「他竟已突破？！」"
      }
      return makeLongBody("林渊夺得秘宝大获全胜，顺势立威。") + "\n然而密信背后突然浮现更深杀机，脚步声逼近门外……"
    })
    hoisted.loadChapterSummaries.mockResolvedValue({
      entries: [
        { chapter: 1, happened: "林渊遭族老刁难陷入危机", stateChanges: [], keyReveals: [], endingHook: "黑影冷笑逼近死局" },
        { chapter: 2, happened: "林渊反杀得手震慑全场", stateChanges: [], keyReveals: [], endingHook: "他竟已突破" },
        { chapter: 3, happened: "林渊大获全胜夺得秘宝", stateChanges: [], keyReveals: [], endingHook: "密信背后另有杀机" },
      ],
      lastUpdated: "2026-12-29T00:00:00Z",
    })
    hoisted.loadEmotionalArcs.mockResolvedValue({
      beats: [
        { character: "林渊", chapterNumber: 1, emotion: "压抑", intensity: 0.7, trigger: "族老刁难", notes: "" },
        { character: "林渊", chapterNumber: 2, emotion: "爽快", intensity: 0.85, trigger: "反杀立威", notes: "" },
        { character: "林渊", chapterNumber: 3, emotion: "振奋", intensity: 0.8, trigger: "夺宝突破", notes: "" },
      ],
      lastUpdated: "2026-12-29T00:00:00Z",
    })

    const report = await auditCommercialConversion(PROJECT, {
      platform: "tomato",
      protagonistName: "林渊",
    })

    expect(report.platform).toBe("tomato")
    expect(report.analyzedChapterCount).toBe(3)
    expect(report.mcSpotlightRatio.ratio).toBe(1)
    expect(report.mcSpotlightRatio.absenceWarning).toBe(false)
    expect(report.chapterEndHookSlope.strongHookDensity).toBe(1)
    expect(report.payoffLatency.breachedThreshold).toBe(false)
    expect(report.overallStatus).toBe("pass")
    const golden3 = report.goldenNodeVerdicts.find((v) => v.nodeId === "golden_3_chapters")
    expect(golden3?.status).toBe("pass")
  })

  it("flags MC consecutive absence > 2 chapters, payoff latency breach, and high drop-off risk", async () => {
    const files: DiscoveredChapterFile[] = [1, 2, 3, 4, 5, 6].map((n) => ({
      name: `ch-${n}.md`,
      path: `${PROJECT}/QM/chapters/ch-${n}.md`,
      dirPriority: 0,
      byName: n,
    }))
    hoisted.discoverProjectChapterFiles.mockResolvedValue(files)
    hoisted.readFile.mockImplementation(async (path: string) => {
      if (path.includes("ch-1")) {
        return makeLongBody("林渊在茶馆闲聊，喝了一口清茶，今日天气晴朗。")
      }
      return makeLongBody("配角甲与配角乙议论街市琐事，彼此寒暄几句后各自散去。")
    })
    hoisted.loadChapterSummaries.mockResolvedValue({
      entries: [1, 2, 3, 4, 5, 6].map((ch) => ({
        chapter: ch,
        happened: ch === 1 ? "林渊喝茶" : "配角甲闲聊日常",
        stateChanges: [],
        keyReveals: [],
        endingHook: "",
      })),
      lastUpdated: "2026-12-29T00:00:00Z",
    })

    const report = await auditCommercialConversion(PROJECT, {
      platform: "tomato",
      protagonistName: "林渊",
    })

    expect(report.mcSpotlightRatio.maxConsecutiveAbsentChapters).toBe(5)
    expect(report.mcSpotlightRatio.absenceWarning).toBe(true)
    expect(report.payoffLatency.breachedThreshold).toBe(true)
    expect(report.payoffLatency.maxLatencyChapters).toBeGreaterThan(3)
    expect(report.dropOffRiskHeatmap.some((h) => h.riskLevel === "high")).toBe(true)
    expect(report.overallStatus).toBe("fail")
    expect(report.recommendations.some((r) => r.includes("连续缺席"))).toBe(true)
  })

  it("evaluates trial push, custom paywall chapter, and volume switch retention nodes", async () => {
    const targetChapters = [25, 26, 27, 50, 51, 52, 60, 61, 62]
    hoisted.loadChapterSummaries.mockResolvedValue({
      entries: targetChapters.map((ch) => ({
        chapter: ch,
        happened:
          ch === 50
            ? "林渊启程前往新卷北境，卷末突破反杀震慑四方"
            : "林渊迎战强敌并实现反杀突破",
        stateChanges: [{ kind: "character", entity: "林渊", change: "境界提升" }],
        keyReveals: [],
        endingHook: "突然门外杀机暴涨，黑影冷笑问道：「你真以为结束了？」",
      })),
      lastUpdated: "2026-12-29T00:00:00Z",
    })

    const report = await auditCommercialConversion(PROJECT, {
      platform: "qidian",
      protagonistName: "林渊",
      paywallChapter: 61,
    })

    const trial = report.goldenNodeVerdicts.find((v) => v.nodeId === "trial_push_100k")
    const paywall = report.goldenNodeVerdicts.find((v) => v.nodeId === "paywall_vip_shelf")
    const volSwitch = report.goldenNodeVerdicts.find((v) => v.nodeId === "volume_switch_retention")

    expect(trial?.status).toBe("pass")
    expect(paywall?.chapterRange).toEqual([58, 63])
    expect(paywall?.status).toBe("pass")
    expect(volSwitch?.status).toBe("pass")
  })

  it("Issue #151 P2: streams chapters with bounded concurrency (<=8) without retaining chapter bodies", async () => {
    const count = 20
    const files: DiscoveredChapterFile[] = Array.from({ length: count }, (_, idx) => ({
      name: `第${idx + 1}章.md`,
      path: `${PROJECT}/QM/chapters/第${idx + 1}章.md`,
      dirPriority: 0,
      byName: idx + 1,
    }))
    hoisted.discoverProjectChapterFiles.mockResolvedValue(files)

    let activeReads = 0
    let maxConcurrentReads = 0
    hoisted.readFile.mockImplementation(async (path: string) => {
      activeReads += 1
      if (activeReads > maxConcurrentReads) maxConcurrentReads = activeReads
      await new Promise((resolve) => setTimeout(resolve, 2))
      activeReads -= 1
      return `---\ntitle: ${path}\n---\n林渊突破重围反杀强敌，突然黑影冷笑问道：「真以为结束了？」`
    })

    const report = await auditCommercialConversion(PROJECT, {
      platform: "tomato",
      protagonistName: "林渊",
    })

    expect(report.analyzedChapterCount).toBe(count)
    expect(maxConcurrentReads).toBeGreaterThan(1)
    expect(maxConcurrentReads).toBeLessThanOrEqual(8)
  })
})
