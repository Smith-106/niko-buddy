import { describe, expect, it } from "vitest"
import {
  arabicToChineseDigits,
  formatMonthDayToChinese,
  formatNormalize,
  formatYearToChinese,
  normalizeMojibakeWithScore,
  textBadnessScore,
} from "./format-normalizer"

describe("format-normalizer (Wave 25 branch coverage)", () => {
  it("covers number converters edge bounds and textBadnessScore control/mojibake tiers", () => {
    expect(arabicToChineseDigits(-1)).toBe("-1")
    expect(arabicToChineseDigits(0)).toBe("零")
    expect(arabicToChineseDigits(15)).toBe("十五")
    expect(arabicToChineseDigits(200)).toBe("二百")
    expect(arabicToChineseDigits(203)).toBe("二百三")
    expect(arabicToChineseDigits(10000)).toBe("10000")
    expect(formatYearToChinese(999)).toBe("999")
    expect(formatYearToChinese(2026)).toBe("二零二六年")
    expect(formatMonthDayToChinese(0, 5)).toBe("0月5日")
    expect(formatMonthDayToChinese(13, 1)).toBe("13月1日")
    expect(formatMonthDayToChinese(3, 15)).toBe("三月十五日")

    expect(textBadnessScore("")).toBe(0)
    expect(textBadnessScore("ctrl:\u0003\u000B\u000C\u0015\u0085")).toBe(1000)
    expect(textBadnessScore("caf\u00E9 \u00E0\u00E9")).toBe(25)
    expect(textBadnessScore("中文\u00E9")).toBe(25)
  })

  it("repairs UTF-8-as-GBK subruns, Latin1-as-GBK, mixed prefixes and skips non-improving segments", () => {
    expect(normalizeMojibakeWithScore("")).toEqual({
      text: "",
      changed: false,
      beforeScore: 0,
      afterScore: 0,
      repairCount: 0,
    })
    expect(normalizeMojibakeWithScore("正常纯中文文本，毫无乱码。").changed).toBe(false)

    // Real UTF-8 bytes misdecoded as GBK (contains CJK + ASCII/CJK punct so isValidDecodedUtf8FromGbk extends cleanly)
    const gbkDecoder = new TextDecoder("gbk", { fatal: false })
    const utf8Bytes = new TextEncoder().encode("林深踏入荒原，夜色如墨！")
    const utf8AsGbk = gbkDecoder.decode(utf8Bytes)
    const mixedInput = `前缀甲${utf8AsGbk}后缀`
    const repairedMixed = normalizeMojibakeWithScore(mixedInput)
    expect(repairedMixed.changed).toBe(true)
    expect(repairedMixed.text).toContain("林深踏入荒原")
    expect(repairedMixed.repairCount).toBeGreaterThanOrEqual(1)

    // Latin-1 encoded GBK bytes ("\u00C4\u00E3\u00BA\u00C3" => "你好" in GBK)
    const latin1GbkRes = normalizeMojibakeWithScore("\u00C4\u00E3\u00BA\u00C3")
    expect(latin1GbkRes.changed).toBe(true)
    expect(latin1GbkRes.text).toBe("你好")

    // Legacy fallback & segment whose badness cannot drop further (U+FFFD alone stays unchanged)
    expect(normalizeMojibakeWithScore("不可逆\uFFFD乱码").changed).toBe(false)
    expect(normalizeMojibakeWithScore("cafÃ© and donâ€™t").text).toContain("café")
  })

  it("isolates balanced-paren URLs, advances U+F000 sentinels, normalizes quotes/punct/pangu and caps exclamations", () => {
    const sentinelInput = [
      "保留哨兵\uF000符号，访问 https://example.com/docs, 与 https://example.com/raw.",
      "“双引”『单引』\u201D右开\u201C，\u2019右单\u2018...",
      "——破折号---测试,, 2026年12月08日!",
      "一!二!三!四!五!六!七!",
      "因此English词与中文混排。",
    ].join("\n")

    const res = formatNormalize(sentinelInput, {
      enableColloquial: true,
      enableFullwidth: true,
      enablePangu: true,
      enableDeleteOnSight: false,
      enableMojibakeFix: true,
      maxReplacements: 10,
      replacements: [
        { from: "删掉此套话", to: [], deleteInstead: true },
        { from: "空目标", to: [], deleteInstead: false },
        { from: "因此", to: ["故而"] },
      ],
    })

    expect(res.changed).toBe(true)
    expect(res.text).toContain("https://example.com/docs")
    expect(res.text).toContain("https://example.com/raw")
    expect(res.text).toContain("\uF000")
    expect(res.text).toContain("二零二六年十二月八日")
    expect(res.exclamationReduced).toBeGreaterThanOrEqual(2)
    expect(res.panguSpaced).toBeGreaterThanOrEqual(1)

    const emptyRes = formatNormalize("")
    expect(emptyRes.changed).toBe(false)

    const deleteEntryRes = formatNormalize("这里删掉此套话，还有空目标保留。", {
      enableDeleteOnSight: true,
      enableMojibakeFix: false,
      maxReplacements: 1,
      replacements: [
        { from: "删掉此套话", to: [], deleteInstead: true },
        { from: "空目标", to: [], deleteInstead: false },
      ],
    })
    expect(deleteEntryRes.replacementCount).toBe(1)
    expect(deleteEntryRes.text).toContain("空目标")
    expect(deleteEntryRes.text).not.toContain("删掉此套话")
  })
})
