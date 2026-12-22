import { describe, expect, it } from "vitest"
import {
  arabicToChineseDigits,
  formatMonthDayToChinese,
  formatNormalize,
  formatYearToChinese,
  normalizeMojibakeWithScore,
  textBadnessScore,
} from "./format-normalizer"

describe("format-normalizer edge branch coverage", () => {
  it("preserves URLs while stripping trailing sentence punctuation", () => {
    const res = formatNormalize(
      "参考 https://en.wikipedia.org/wiki/Foo_bar. 以及 (见 https://example.com/a/b), 结束.",
      { enableFullwidth: true },
    )
    expect(res.text).toContain("https://en.wikipedia.org/wiki/Foo_bar。")
    expect(res.text).toContain("https://example.com/a/b）")
    expect(res.text).toContain("， 结束。")

    // \uF000 哨兵冲突自增 + 行内代码透传 + 非平衡右括号剥离
    const balanced = formatNormalize(
      "\uF000 详见 https://example.com/x) 和 `code`.",
      { enableFullwidth: true },
    )
    expect(balanced.text).toContain("https://example.com/x）")
    expect(balanced.text).toContain("`code`")
  })

  it("scores control characters, PUA, replacement char, and latin-extended bursts", () => {
    expect(textBadnessScore("")).toBe(0)
    expect(textBadnessScore("a\ufffdb")).toBeGreaterThanOrEqual(1000)
    expect(textBadnessScore("a\x01\x0b\x0c\x1f\x80b")).toBeGreaterThanOrEqual(1000)
    expect(textBadnessScore("a\ue001b")).toBeGreaterThanOrEqual(150)
    expect(textBadnessScore("中文é")).toBeGreaterThanOrEqual(25)
    expect(textBadnessScore("éè")).toBeGreaterThanOrEqual(25)
    // Valid GBK bytes for CJK punctuation (、。) — decodes without CJK ideographs, so GBK-from-Latin1 rejects it
    const nonCjkGbk = normalizeMojibakeWithScore("\xa1\xa2\xa1\xa3")
    expect(nonCjkGbk.changed).toBe(false)
  })

  it("covers options combinations and Chinese numeral boundary cases", () => {
    expect(arabicToChineseDigits(-1)).toBe("-1")
    expect(arabicToChineseDigits(1.5)).toBe("1.5")
    expect(arabicToChineseDigits(0)).toBe("零")
    expect(arabicToChineseDigits(10)).toBe("十")
    expect(arabicToChineseDigits(20)).toBe("二十")
    expect(arabicToChineseDigits(100)).toBe("一百")
    expect(arabicToChineseDigits(105)).toBe("一百五")
    expect(formatYearToChinese(999)).toBe("999")
    expect(formatYearToChinese(2026)).toBe("二零二六年")
    expect(formatMonthDayToChinese(0, 10)).toBe("0月10日")
    expect(formatMonthDayToChinese(3, 15)).toBe("三月十五日")

    const custom = formatNormalize("非常好的test测试，哈哈哈哈！！！", {
      enableColloquial: true,
      enableDeleteOnSight: false,
      enablePangu: true,
      enableMojibakeFix: false,
      maxReplacements: 1,
      replacements: [
        { from: "哈哈哈哈", to: [], deleteInstead: true },
        { from: "测试", to: [] },
        { from: "非常", to: ["极"] },
      ],
    })
    expect(custom.text).toContain("test")
    expect(custom.changed).toBe(true)
  })
})
