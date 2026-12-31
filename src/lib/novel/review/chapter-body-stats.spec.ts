// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import {
  computeAuthoritativeBodyStats,
  countAuthoritativeNonWhitespaceChars,
} from "./chapter-body-stats"

describe("chapter-body-stats (#220-4)", () => {
  it("computes authoritative hanzi, non-whitespace, dialogue ratio, sentence mean, and paragraph P95", () => {
    const body = [
      "夜雨初歇，青石巷寂静无声。",
      "“你终于来了。”林渊低声说道。",
      "他抬手拂去袖口水珠，转身望向灯火深处，心念电转之间已将整座宅院的暗哨位置记在心中。",
      "「不错，正是今夜。」老者颔首。",
    ].join("\n\n")

    const rawText = `---\ntitle: 第十章\n---\n# 第十章 夜雨\n\n${body}`
    const stats = computeAuthoritativeBodyStats(body, { rawText })

    expect(stats.rawCharCount).toBe(rawText.length)
    expect(stats.bodyCharCount).toBe(body.length)
    expect(stats.totalCharCount).toBe(countAuthoritativeNonWhitespaceChars(body))
    expect(stats.pureHanziCount).toBeGreaterThan(50)
    expect(stats.pureHanziCount).toBeLessThan(stats.totalCharCount)
    expect(stats.paragraphCount).toBe(4)
    expect(stats.sentenceCount).toBe(6)
    expect(stats.dialogueCharCount).toBe(countAuthoritativeNonWhitespaceChars("你终于来了。不错，正是今夜。"))
    expect(stats.dialogueRatio).toBeCloseTo(stats.dialogueCharCount / stats.totalCharCount, 4)
    expect(stats.meanSentenceLength).toBeGreaterThan(8)
    expect(stats.paragraphLengthP95).toBeGreaterThanOrEqual(stats.meanSentenceLength)
  })

  it("handles empty text, ASCII/digits, and Unicode surrogate pairs (CJK Ext-B & emoji) accurately", () => {
    const empty = computeAuthoritativeBodyStats("")
    expect(empty).toEqual({
      pureHanziCount: 0,
      totalCharCount: 0,
      rawCharCount: 0,
      bodyCharCount: 0,
      lineCount: 0,
      paragraphCount: 0,
      sentenceCount: 0,
      dialogueCharCount: 0,
      dialogueRatio: 0,
      meanSentenceLength: 0,
      paragraphLengthP95: 0,
    })

    // 𠀀 is U+20000 (CJK Extension B, 2 UTF-16 code units, 1 code point, 1 pure Hanzi)
    // 😀 is 1 non-whitespace code point, 0 pure Hanzi
    const mixed = "𠀀字123 ABC　\t😀"
    expect(computeAuthoritativeBodyStats(mixed).pureHanziCount).toBe(2)
    expect(countAuthoritativeNonWhitespaceChars(mixed)).toBe(9)

    const singlePara = computeAuthoritativeBodyStats("“你好世界”")
    expect(singlePara.paragraphCount).toBe(1)
    expect(singlePara.paragraphLengthP95).toBe(6)
    expect(singlePara.dialogueCharCount).toBe(4)
    expect(singlePara.dialogueRatio).toBe(0.6667)
  })
})
