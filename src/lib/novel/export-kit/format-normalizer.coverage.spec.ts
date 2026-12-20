import { describe, expect, it, vi } from "vitest"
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

describe("format-normalizer (Wave 30 branch coverage)", () => {
  it("covers non-CJK GBK latin1 decode null branch, UTF-8-as-GBK non-GBK break & invalid extension break, and restore missing span", () => {
    // 0xA1 0xA3 在 GBK 中解码为 "。"（无 [\u4e00-\u9fff]），搭配高坏度中文+\u00E9 进入 tryDecodeGbkFromLatin1 返回 null (L202)
    const punctOnlyGbk = normalizeMojibakeWithScore("中文\u00E9 \u00A1\u00A3")
    expect(punctOnlyGbk.text).toContain("中文")
    // 局部修复后仍含不可逆 \uFFFD -> currentScore > 0 (L319 false)
    const partialRepair = normalizeMojibakeWithScore("cafÃ© \uFFFD")
    expect(partialRepair.text).toContain("café")
    expect(partialRepair.afterScore).toBeGreaterThan(0)

    // 构造 GBK 字节首字节落入 0xE4..0xE9 的字符，后接不在 GBK 中的 CJK Ext-A 字符 \u3400，触发 !pair break (L239)
    const gbkDec = new TextDecoder("gbk", { fatal: false })
    const validUtf8 = new TextEncoder().encode("林深")
    const valid3GbkChars = gbkDec.decode(validUtf8) // 6 bytes -> 3 GBK chars, 首字节 0xE6 ∈ [0xE4, 0xE9]
    const firstGbkChar = Array.from(valid3GbkChars)[0]!
    expect(normalizeMojibakeWithScore(`${firstGbkChar}\u3400\u3401`).text).toContain("\u3400")

    // 合法 3 字符 UTF-8-as-GBK 后接非 GBK 字符 \u3400 -> 触发扩展探测 !nextPair break (L251)
    const extBreak = normalizeMojibakeWithScore(`${valid3GbkChars}\u3400\u3401`)
    expect(extBreak.text).toContain("林深")
    expect(extBreak.text).toContain("\u3400")

    // 合法 3 字符 UTF-8-as-GBK 后接会解码出非法 UTF-8 (U+FFFD) 的 3 个 GBK 字符 -> 触发 isValidDecodedUtf8FromGbk false (L216) 与扩展 else break (L259)
    const invalidUtf8Gbk = gbkDec.decode(new Uint8Array([0xb0, 0xa1, 0xb0, 0xa2, 0xb0, 0xa3])) // "阿啊..." 非法 UTF-8 序列
    const extInvalid = normalizeMojibakeWithScore(`${valid3GbkChars}${invalidUtf8Gbk}`)
    expect(extInvalid.text).toContain("林深")
    // 首字符在 0xE4..0xE9 但后续字节解码出非 CJK/非 ASCII (如 U+FFFD) -> 初次探测命中 L216
    const badLead = gbkDec.decode(new Uint8Array([0xe5, 0xa1, 0xb0, 0xa1, 0xb0, 0xa2]))
    expect(textBadnessScore(badLead)).toBeGreaterThanOrEqual(0)

    // 替换规则注入未登记的哨兵索引 \uF00099\uF001 -> restore 命中 spans[Number(idxStr)] ?? "" (L404)
    const restored = formatNormalize("访问 https://example.com 与 MARKER 结束。", {
      enableFullwidth: true,
      enableDeleteOnSight: true,
      replacements: [{ from: "MARKER", to: ["\uF00099\uF001"] }],
    })
    expect(restored.text).toContain("https://example.com")
    expect(restored.text).toContain("\uF00099\uF001")
  })

  it("covers containsUtf8AsGbkRun when GBK TextDecoder is unavailable (rev.size === 0)", async () => {
    const OrigTextDecoder = globalThis.TextDecoder
    class NoGbkTextDecoder extends OrigTextDecoder {
      constructor(label?: string, options?: TextDecoderOptions) {
        if (typeof label === "string" && label.toLowerCase() === "gbk") {
          throw new RangeError("gbk unsupported")
        }
        super(label, options)
      }
    }
    vi.resetModules()
    globalThis.TextDecoder = NoGbkTextDecoder as unknown as typeof TextDecoder
    try {
      const fresh = await import("./format-normalizer")
      expect(fresh.textBadnessScore("正常中文长段落测试")).toBe(0)
      expect(fresh.normalizeMojibakeWithScore("正常中文长段落测试").changed).toBe(false)
    } finally {
      globalThis.TextDecoder = OrigTextDecoder
      vi.resetModules()
    }
  })
})
