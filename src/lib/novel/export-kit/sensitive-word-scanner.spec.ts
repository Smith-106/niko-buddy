// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import {
  DEFAULT_SENSITIVE_LEXICON,
  applySafeDesensitizeSuggestion,
  scanSensitiveWords,
} from "./sensitive-word-scanner"

describe("sensitive-word-scanner (#173.1)", () => {
  it("默认不误伤常规玄幻/武侠/都市正文", () => {
    const cleanProse = [
      "林渊拔出青霜剑，寒芒映过石阶上的残血，剑气直逼殿前禁军。",
      "朝廷密使冷笑一声，道：「皇帝早有密旨，毒雾散尽前谁也不得下山。」",
      "夜雨滂沱，他杀出重围，在生死一线间守住了宗门古卷。",
    ].join("\n\n")

    const report = scanSensitiveWords(cleanProse)
    expect(DEFAULT_SENSITIVE_LEXICON.length).toBeGreaterThanOrEqual(20)
    expect(report.matches).toEqual([])
    expect(report.strictCount).toBe(0)
    expect(report.highRiskCount).toBe(0)
    expect(report.hasStrictHits).toBe(false)
  })

  it("准确区分 strict 严禁与 highRisk 高风险分级并返回行列位置与脱敏建议", () => {
    const text = "第一行平淡无奇。\n第二行提到地下赌场与血肉横飞的战场。"
    const report = scanSensitiveWords(text)

    expect(report.matches).toHaveLength(2)
    expect(report.strictCount).toBe(1)
    expect(report.highRiskCount).toBe(1)
    expect(report.hasStrictHits).toBe(true)

    const [first, second] = report.matches
    expect(first?.word).toBe("地下赌场")
    expect(first?.severity).toBe("strict")
    expect(first?.line).toBe(2)
    expect(first?.column).toBe(6)
    expect(first?.suggestion).toBe("地下赌坊")

    expect(second?.word).toBe("血肉横飞")
    expect(second?.severity).toBe("highRisk")
    expect(second?.line).toBe(2)
    expect(second?.suggestion).toBe("惨烈不堪")
  })

  it("支持纯内存自定义扩展词条、最长匹配与单处忽略", () => {
    const text = "暗巷里藏着违禁秘药，另一处也藏着违禁秘药。"
    const customEntries = [
      { word: "违禁", severity: "highRisk" as const, category: "自定义" },
      { word: "违禁秘药", severity: "strict" as const, category: "自定义", suggestion: "禁制丹药" },
    ]

    const firstScan = scanSensitiveWords(text, { customEntries })
    expect(firstScan.matches).toHaveLength(2)
    expect(firstScan.matches[0]?.word).toBe("违禁秘药")
    expect(firstScan.matches[0]?.severity).toBe("strict")

    const ignoredScan = scanSensitiveWords(text, {
      customEntries,
      ignoredIds: [firstScan.matches[0]!.id],
    })
    expect(ignoredScan.ignoredCount).toBe(1)
    expect(ignoredScan.activeMatches).toHaveLength(1)
    expect(ignoredScan.activeMatches[0]?.id).toBe(firstScan.matches[1]!.id)
  })

  it("applySafeDesensitizeSuggestion 仅对复制副本执行定点/全量脱敏且不污染输入或已忽略项", () => {
    const original = "他查封了地下赌场，目睹现场血肉横飞。"
    const scan = scanSensitiveWords(original)
    const ignoredFirst = scanSensitiveWords(original, { ignoredIds: [scan.matches[0]!.id] })

    const partial = applySafeDesensitizeSuggestion(original, ignoredFirst.matches)
    expect(partial.appliedCount).toBe(1)
    expect(partial.text).toBe("他查封了地下赌场，目睹现场惨烈不堪。")
    expect(original).toBe("他查封了地下赌场，目睹现场血肉横飞。")

    const masked = applySafeDesensitizeSuggestion(original, scan.matches, {
      targetMatchIds: [scan.matches[0]!.id],
      mode: "mask",
    })
    expect(masked.appliedCount).toBe(1)
    expect(masked.text).toBe("他查封了地***，目睹现场血肉横飞。")
  })

  it("万字（10,000+ 字）扫描耗时严格 < 20ms", () => {
    // 先预热默认 Trie，模拟正常运行时长文扫描
    scanSensitiveWords("预热")
    const unit = "风吹过青云山巅的古松，少年收剑归鞘，回望灯火通明的长街与蜿蜒山道。"
    const longChapter = `${unit.repeat(320)}\n地下赌场\n${unit.repeat(20)}`
    expect(longChapter.length).toBeGreaterThanOrEqual(10_000)

    const report = scanSensitiveWords(longChapter)
    expect(report.scannedChars).toBeGreaterThanOrEqual(10_000)
    expect(report.strictCount).toBe(1)
    expect(report.durationMs).toBeLessThan(20)
  })
})
