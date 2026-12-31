// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  DEFAULT_FIRST_SCREEN_CHARS,
  MOBILE_HEAT_BRICK_MIN_LINES,
  MOBILE_HEAT_WARN_MIN_LINES,
  MOBILE_PLATFORM_PRESETS,
  analyzeMobileReadingMetrics,
  suggestParagraphSplitPoints,
} from "./mobile-reading-metrics"

function repeatCjk(count: number, unit = "剑"): string {
  return unit.repeat(count)
}

function buildSentenceBlock(sentenceCount: number, sentence = "他缓步踏入青石大殿，目光扫过寂静无声的廊柱。"): string {
  return Array.from({ length: sentenceCount }, () => sentence).join("")
}

describe("mobile-reading-metrics — 6 寸竖屏折行密度纯算术标尺 (#168.F6)", () => {
  it("按三平台字宽预设（起点 17 / 番茄 19 / 护眼 21）精确估算折行并保持单调性", () => {
    // 180 个全角字：起点 ceil(180/17)=11(brick)，番茄 ceil(180/19)=10(warn)，护眼 ceil(180/21)=9(warn)
    const para = repeatCjk(180)
    const qidian = analyzeMobileReadingMetrics(para, { preset: "qidian" })
    const fanqie = analyzeMobileReadingMetrics(para, { preset: "fanqie" })
    const comfort = analyzeMobileReadingMetrics(para, { preset: "comfort" })

    expect(MOBILE_PLATFORM_PRESETS.qidian.charsPerLine).toBe(17)
    expect(MOBILE_PLATFORM_PRESETS.fanqie.charsPerLine).toBe(19)
    expect(MOBILE_PLATFORM_PRESETS.comfort.charsPerLine).toBe(21)

    expect(qidian.paragraphs[0]!.estimatedLines).toBe(11)
    expect(qidian.paragraphs[0]!.heatLevel).toBe("brick")

    expect(fanqie.paragraphs[0]!.estimatedLines).toBe(10)
    expect(fanqie.paragraphs[0]!.heatLevel).toBe("warn")

    expect(comfort.paragraphs[0]!.estimatedLines).toBe(9)
    expect(comfort.paragraphs[0]!.heatLevel).toBe("warn")

    expect(qidian.paragraphs[0]!.estimatedLines).toBeGreaterThan(fanqie.paragraphs[0]!.estimatedLines)
    expect(fanqie.paragraphs[0]!.estimatedLines).toBeGreaterThan(comfort.paragraphs[0]!.estimatedLines)
  })

  it("半角 ASCII 按 0.5 全角字宽折算", () => {
    // 38 个 ASCII 字符 = 19 全角字宽，在番茄 19 字/行 下恰好 1 行
    const asciiPara = "A".repeat(38)
    const report = analyzeMobileReadingMetrics(asciiPara, { preset: "fanqie" })
    expect(report.paragraphs[0]!.visualWidth).toBe(19)
    expect(report.paragraphs[0]!.estimatedLines).toBe(1)
  })

  it("严格按 1-7 行 normal、8-10 行 warn、11+ 行 brick 分级", () => {
    // 番茄 19 字/行：133=7行(normal)，152=8行(warn)，190=10行(warn)，209=11行(brick)
    const content = [
      repeatCjk(133, "甲"),
      repeatCjk(152, "乙"),
      repeatCjk(190, "丙"),
      repeatCjk(209, "丁"),
    ].join("\n\n")

    const report = analyzeMobileReadingMetrics(content, { preset: "fanqie" })
    expect(MOBILE_HEAT_WARN_MIN_LINES).toBe(8)
    expect(MOBILE_HEAT_BRICK_MIN_LINES).toBe(11)

    expect(report.paragraphs.map((p) => p.estimatedLines)).toEqual([7, 8, 10, 11])
    expect(report.paragraphs.map((p) => p.heatLevel)).toEqual(["normal", "warn", "warn", "brick"])
    expect(report.summary.normalParagraphCount).toBe(1)
    expect(report.summary.warnParagraphCount).toBe(2)
    expect(report.summary.brickParagraphCount).toBe(1)
  })

  it("准确标记首屏 ~340 字红线落点与跨段字符截断索引", () => {
    // 段落 1 = 200 字，段落 2 = 200 字 -> 红线落在第 2 段的第 140 字处
    const content = [repeatCjk(200, "一"), repeatCjk(200, "二"), repeatCjk(100, "三")].join("\n")
    const report = analyzeMobileReadingMetrics(content, { preset: "fanqie" })

    expect(report.summary.firstScreenTargetChars).toBe(DEFAULT_FIRST_SCREEN_CHARS)
    expect(report.summary.firstScreenReached).toBe(true)
    expect(report.summary.firstScreenBoundaryParagraphIndex).toBe(2)
    expect(report.summary.firstScreenParagraphCount).toBe(2)
    expect(report.paragraphs[0]!.inFirstScreen).toBe(true)
    expect(report.paragraphs[0]!.crossesFirstScreenBoundary).toBe(false)
    expect(report.paragraphs[1]!.inFirstScreen).toBe(true)
    expect(report.paragraphs[1]!.crossesFirstScreenBoundary).toBe(true)
    expect(report.paragraphs[1]!.firstScreenCutoffIndex).toBe(140)
    expect(report.paragraphs[2]!.inFirstScreen).toBe(false)
    expect(report.paragraphs[2]!.firstScreenCutoffIndex).toBeNull()
  })

  it("正文不足 340 字时标记 firstScreenReached=false 且无跨段红线", () => {
    const content = "「走吧。」\n他转身推开木门。"
    const report = analyzeMobileReadingMetrics(content, { preset: "fanqie" })

    expect(report.summary.firstScreenReached).toBe(false)
    expect(report.summary.firstScreenBoundaryParagraphIndex).toBeNull()
    expect(report.summary.firstScreenCharCount).toBe(report.summary.totalChars)
    expect(report.summary.firstScreenVerdict).toBe("airy")
  })

  it("准确计算对话留白比：高对话短段章节显著高于纯黑砖叙述章节", () => {
    const airyChapter = [
      "「你真要现在动手？」",
      "「不等了。」",
      "她按住剑柄。",
      "「外面已经起雾了。」",
    ].join("\n")

    const brickChapter = [buildSentenceBlock(12), buildSentenceBlock(12)].join("\n")

    const airyReport = analyzeMobileReadingMetrics(airyChapter, { preset: "fanqie" })
    const brickReport = analyzeMobileReadingMetrics(brickChapter, { preset: "fanqie" })

    expect(airyReport.summary.dialogueParagraphCount).toBe(3)
    expect(airyReport.summary.dialogueParagraphRatio).toBeCloseTo(0.75, 4)
    expect(airyReport.summary.dialogueWhitespaceRatio).toBeGreaterThan(0.8)

    expect(brickReport.summary.dialogueParagraphCount).toBe(0)
    expect(brickReport.summary.dialogueWhitespaceRatio).toBe(0)
    expect(brickReport.summary.firstScreenVerdict).toBe("wall")
  })

  it("为 warn/brick 段落生成自然句末只读断段建议，normal 段落返回空数组且不改写原文", () => {
    const normalPara = "他抬头看了眼天色，收起油灯转身走入雨幕。"
    expect(suggestParagraphSplitPoints(normalPara, "fanqie")).toEqual([])

    const brickPara = buildSentenceBlock(12)
    const snapshot = `${brickPara}`
    const suggestions = suggestParagraphSplitPoints(brickPara, "fanqie")

    expect(brickPara).toBe(snapshot)
    expect(suggestions.length).toBeGreaterThanOrEqual(2)
    for (const s of suggestions) {
      expect(s.reasonCode).toBe("brick_wall_split")
      expect(s.charOffset).toBeGreaterThan(0)
      expect(s.charOffset).toBeLessThan(brickPara.length)
      expect(s.boundaryKind).toBe("sentence")
      expect(s.beforePreview.length).toBeGreaterThan(0)
      expect(s.afterPreview.length).toBeGreaterThan(0)
      expect(s.linesBeforeSplit).toBeLessThan(MOBILE_HEAT_WARN_MIN_LINES)
    }
  })

  it("自动剥离 YAML frontmatter，空文本安全返回零态，且声明 P2 只读不越权策略", () => {
    const withFrontmatter = [
      "---",
      "chapter: 12",
      "title: 雨夜",
      "---",
      "「谁在外面？」",
      "风吹过廊檐。",
    ].join("\n")

    const report = analyzeMobileReadingMetrics(withFrontmatter)
    expect(report.paragraphs).toHaveLength(2)
    expect(report.paragraphs[0]!.text).toBe("「谁在外面？」")
    expect(report.gatePolicy).toEqual({
      priority: "P2",
      overridesConsistencyP0: false,
      overridesAntiAiP1: false,
      deterministic: true,
      zeroLlm: true,
      readOnly: true,
    })

    const emptyReport = analyzeMobileReadingMetrics("   \n\n  ")
    expect(emptyReport.paragraphs).toHaveLength(0)
    expect(emptyReport.splitSuggestions).toHaveLength(0)
    expect(emptyReport.summary.totalChars).toBe(0)
  })

  it("单章 4000 字确定性计算耗时远低于 5ms（放宽 CI 抖动上限至 50ms）且两次调用结果完全一致", () => {
    const chapter = Array.from({ length: 20 }, (_, i) =>
      i % 3 === 0 ? "「先撤退，别恋战！」" : buildSentenceBlock(9),
    ).join("\n\n")

    const t0 = performance.now()
    const run1 = analyzeMobileReadingMetrics(chapter, { preset: "fanqie" })
    const elapsed = performance.now() - t0
    const run2 = analyzeMobileReadingMetrics(chapter, { preset: "fanqie" })

    expect(run1).toEqual(run2)
    expect(elapsed).toBeLessThan(50)
  })

  it("静态导入隔离守卫：零引用 canon/**、character-state 或 secrecy-locks", () => {
    const metricsSrc = readFileSync(resolve(__dirname, "./mobile-reading-metrics.ts"), "utf8")
    const componentSrc = readFileSync(
      resolve(__dirname, "../../../components/review/mobile-reader-simulator.tsx"),
      "utf8",
    )
    const forbiddenRe = /from\s+["'][^"']*(?:\/canon\/|character-state|secrecy-locks)/
    expect(metricsSrc).not.toMatch(forbiddenRe)
    expect(componentSrc).not.toMatch(forbiddenRe)
  })

  it("Issue #209-13: 过滤 Markdown 标题行与分隔线，不污染首屏段数、字数与留白统计", () => {
    const content = [
      "---",
      "chapter: 18",
      "---",
      "# 第18章 风雨欲来",
      "## 第一节 客栈夜话",
      "「你听见了吗？」",
      "---",
      "***",
      "___",
      "===",
      "———",
      "* * *",
      "窗外雨声拍打着青瓦，油灯摇曳不定。",
    ].join("\n")

    const report = analyzeMobileReadingMetrics(content, { preset: "fanqie" })
    expect(report.paragraphs).toHaveLength(2)
    expect(report.paragraphs.map((p) => p.text)).toEqual([
      "「你听见了吗？」",
      "窗外雨声拍打着青瓦，油灯摇曳不定。",
    ])
    expect(report.summary.firstScreenParagraphCount).toBe(2)
    expect(report.summary.totalChars).toBe(
      "「你听见了吗？」".length + "窗外雨声拍打着青瓦，油灯摇曳不定。".length,
    )
  })
})
