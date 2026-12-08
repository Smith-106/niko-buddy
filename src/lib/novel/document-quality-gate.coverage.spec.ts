import { describe, expect, it, vi } from "vitest"
import {
  detectGarbledTextFault,
  detectStage6MetaCommentaryLeak,
  runDocumentQualityGate,
  runDocumentQualityGateWithSidecar,
  type PaddleOcrSidecarHook,
} from "./document-quality-gate"

describe("document-quality-gate (Wave 25 branch coverage)", () => {
  it("handles page-break delimiter, custom pages option, extraWatermarkPatterns and duplicate banners on one page", () => {
    const raw = [
      "内部草稿水印-X",
      "重复头 第 1 页",
      "正文第一页内容足够长以便超过阈值，这里描绘风雪夜归人与山间灯火的细微变化。",
      "重复头 第 2 页",
      "--- page break ---",
      "重复头 第 3 页",
      "正文第二页继续展开剧情冲突与人物对话，确保可读字符数远大于最低门槛。",
      "---   PAGE BREAK   ---",
      "重复头 第 4 页",
      "正文第三页讲述古刹钟声回荡山谷，夜色渐渐笼罩整片荒原与松林。",
    ].join("\n")

    const res = runDocumentQualityGate(raw, {
      extraWatermarkPatterns: [/^内部草稿水印-/],
    })
    expect(res.pageCount).toBe(3)
    expect(res.watermarkRemovedCount).toBe(1)
    expect(res.removedWatermarkLines).toEqual(["内部草稿水印-X"])
    expect(res.headerFooterRemovedCount).toBe(4)
    expect(res.cleanedText).not.toContain("重复头")

    const explicitPages = runDocumentQualityGate("", {
      pages: ["字少"],
    })
    expect(explicitPages.pageCount).toBe(1)
    expect(explicitPages.ocrRecommended).toBe(true)
    expect(explicitPages.lowDensityPageIndices).toEqual([0])
    expect(explicitPages.diagnosisMessage).toContain("低密度")
  })

  it("covers single-page empty diagnosis and partial low-density pages without triggering OCR recommendation", () => {
    const singleEmpty = runDocumentQualityGate("   ")
    expect(singleEmpty.pageCount).toBe(1)
    expect(singleEmpty.emptyPageIndices).toEqual([0])
    expect(singleEmpty.ocrRecommended).toBe(true)
    expect(singleEmpty.diagnosisMessage).toContain("空白或低密度")

    const partialMulti = runDocumentQualityGate(
      [
        "   ",
        "可读页一：月光照进废弃的庭院，风吹动檐角生锈的铜铃，发出一连串清脆的声响。",
        "可读页二：陈默蹲下身子拨开青苔，指尖触及一道微凉的刻痕，纹路似曾相识。",
        "可读页三：远处的街巷传来巡夜更夫的竹梆声，由远及近，又在拐角处渐渐消散。",
      ].join("\f"),
      { minReadablePageRatio: 0.6 },
    )
    expect(partialMulti.ocrRecommended).toBe(false)
    expect(partialMulti.emptyPageIndices).toEqual([0])
    expect(partialMulti.diagnosisMessage).toBeNull()

    const fortyPercentAffected = runDocumentQualityGate(
      [
        "   ",
        "   ",
        "可读页一：月光照进废弃的庭院，风吹动檐角生锈的铜铃，发出一连串清脆的声响。",
        "可读页二：陈默蹲下身子拨开青苔，指尖触及一道微凉的刻痕，纹路似曾相识。",
      ].join("\f"),
      { minReadablePageRatio: 0.4 },
    )
    expect(fortyPercentAffected.ocrRecommended).toBe(true)
    expect(fortyPercentAffected.warnings.some((w) => w.includes("疑似扫描页"))).toBe(true)
  })

  it("handles sidecar fallback for omitted page entries and default engine name", async () => {
    const invokeOcr = vi.fn<PaddleOcrSidecarHook["invokeOcr"]>(async () => ({
      pages: ["第一章 第一页已由默认引擎识别出完整流畅的中文小说叙事内容。"],
    }))

    const doc = ["   ", "   "].join("\f")
    const res = await runDocumentQualityGateWithSidecar(doc, {
      ocrSidecar: { invokeOcr },
      runOcrIfRecommended: true,
    })
    expect(invokeOcr).toHaveBeenCalledTimes(1)
    expect(res.ocrInvoked).toBe(true)
    expect(res.ocrEngine).toBe("paddleocr-sidecar")
    expect(res.pages[0]).toContain("第一章")
    expect(res.pages[1]).toBe("")
  })

  it("covers empty meta commentary guard, Latin-extended bursts and genuine UTF-8-as-GBK mojibake", () => {
    expect(detectStage6MetaCommentaryLeak("")).toEqual({ leaked: false, matchedPatterns: [] })
    expect(detectStage6MetaCommentaryLeak("   ")).toEqual({ leaked: false, matchedPatterns: [] })

    // Two consecutive Latin-extended chars trigger latinExtendedBurst >= 2
    expect(detectGarbledTextFault("Broken accents: \u00E0\u00E9 inside text.")).toBe(true)
    // Single Latin-extended inside normal CJK prose must not trigger false positive
    expect(detectGarbledTextFault("正文里出现一个\u00E9字符。")).toBe(false)

    // Real UTF-8 bytes decoded as GBK -> hits getGateGbkReverseMap + hasUtf8AsGbkMojibake
    const utf8Bytes = new TextEncoder().encode("林深踏入荒原，风雪扑面而来。")
    const gbkMojibake = new TextDecoder("gbk", { fatal: false }).decode(utf8Bytes)
    expect(detectGarbledTextFault(gbkMojibake)).toBe(true)
  })
})

/** 构造与 document-quality-gate 相同口径的 GBK 双字节 -> CJK 字符表（排除 PUA，确保进入 hasUtf8AsGbkMojibake）。 */
function buildGbkPairToCjkMap(): Map<number, string> {
  const dec = new TextDecoder("gbk")
  const seenCp = new Set<number>()
  const pairToCjk = new Map<number, string>()
  for (let b1 = 0x81; b1 <= 0xfe; b1 += 1) {
    for (let b2 = 0x40; b2 <= 0xfe; b2 += 1) {
      if (b2 === 0x7f) continue
      const s = dec.decode(new Uint8Array([b1, b2]))
      if (s.length !== 1) continue
      const cp = s.codePointAt(0)
      if (cp === undefined || seenCp.has(cp)) continue
      seenCp.add(cp)
      if ((cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0x3400 && cp <= 0x4dbf)) {
        pairToCjk.set((b1 << 8) | b2, s)
      }
    }
  }
  return pairToCjk
}

function encodeGbkCjkBytes(pairToCjk: ReadonlyMap<number, string>, bytes: readonly number[]): string {
  if (bytes.length % 2 !== 0) {
    throw new Error(`Expected even byte length, got ${bytes.length}`)
  }
  let out = ""
  for (let i = 0; i < bytes.length; i += 2) {
    const b1 = bytes[i]!
    const b2 = bytes[i + 1]!
    const ch = pairToCjk.get((b1 << 8) | b2)
    if (!ch) {
      throw new Error(`No CJK GBK mapping for [${b1.toString(16)}, ${b2.toString(16)}]`)
    }
    out += ch
  }
  return out
}

function findLeadPairForCjk(pairToCjk: ReadonlyMap<number, string>, b1: number, b2Range: [number, number]): [number, number] {
  for (let b2 = b2Range[0]; b2 <= b2Range[1]; b2 += 1) {
    if (b2 !== 0x7f && pairToCjk.has((b1 << 8) | b2)) return [b1, b2]
  }
  throw new Error(`No GBK pair for b1=0x${b1.toString(16)} in [0x${b2Range[0].toString(16)}, 0x${b2Range[1].toString(16)}]`)
}

function findAnyPair(
  pairToCjk: ReadonlyMap<number, string>,
  b1Pred: (b1: number) => boolean,
  b2Pred: (b2: number) => boolean,
): [number, number] {
  for (const key of pairToCjk.keys()) {
    const b1 = key >> 8
    const b2 = key & 0xff
    if (b1Pred(b1) && b2Pred(b2)) return [b1, b2]
  }
  throw new Error("No matching GBK CJK pair found")
}

describe("document-quality-gate (Wave 28 RFC 3629 UTF-8 & edge branch coverage)", () => {
  it("retains isolated single-page page-number banner when pageNumFreq count < 2", () => {
    const doc = [
      "第 1 页\n第一页正文描绘清晨山雾与长街石板路的寂静氛围，字数充足确保不被判低密度。",
      "第二页正文完全没有页码横幅，继续推进人物对话与线索调查，字数同样充足。",
      "第三页正文也没有页码横幅，交代古宅密信与夜行者的去向，字数同样充足。",
    ].join("\f")
    const res = runDocumentQualityGate(doc)
    expect(res.headerFooterRemovedCount).toBe(0)
    expect(res.cleanedText).toContain("第 1 页")
  })

  it("handles no-CJK-run fast return, cached reverse map reuse, and unmapped CJK break", () => {
    // 触发 hasUtf8AsGbkMojibake 中 !runs 早退
    expect(detectGarbledTextFault("plain ascii text 12345 without long CJK")).toBe(false)
    // 连续两次正常中文文本：触发 getGateGbkReverseMap 缓存命中
    expect(detectGarbledTextFault("林深踏入荒原风雪扑面而来")).toBe(false)
    expect(detectGarbledTextFault("山谷幽深松涛阵阵夜色渐浓")).toBe(false)

    // 首字属于 0xe4..0xe9 区间，后续含不在 GBK 映射表中的 CJK 字符 U+9FA6 -> 触发 if (!pair) break
    const pairToCjk = buildGbkPairToCjkMap()
    const prefixTail = findAnyPair(pairToCjk, (b1) => b1 >= 0x81 && b1 <= 0xbf, (b2) => b2 === 0x41)
    const prefix = encodeGbkCjkBytes(pairToCjk, [0xe4, 0xb8, ...prefixTail])
    expect(detectGarbledTextFault(`${prefix}\u9fa6`)).toBe(false)
  })

  it("covers all reachable isValidUtf8Bytes and isDecodedCjkOrPrintable branches via pure CJK GBK runs", () => {
    const pairToCjk = buildGbkPairToCjkMap()
    const leadCjkThen = (nextB: number): [number, number, number, number] => [
      0xe4,
      0xb8,
      ...findAnyPair(pairToCjk, (b1) => b1 >= 0x81 && b1 <= 0xbf, (b2) => b2 === nextB),
    ]
    const cjkAscii = leadCjkThen(0x41)
    const [tailB1] = findAnyPair(pairToCjk, (b1) => b1 >= 0x81 && b1 <= 0xbf, (b2) => b2 === 0x41)
    const pad = findAnyPair(pairToCjk, (b1) => b1 >= 0x81 && b1 <= 0x9f, (b2) => b2 === 0x41)

    // 1. 合法 3 字节 CJK + 3 字节 CJK (U+4E01..U+4FFF) -> isDecodedCjkOrPrintable 返回 true
    const cjkTailPair = findAnyPair(pairToCjk, (b1) => b1 >= 0xb8 && b1 <= 0xbf, (b2) => b2 >= 0x80 && b2 <= 0xbf)
    expect(detectGarbledTextFault(encodeGbkCjkBytes(pairToCjk, [...leadCjkThen(0xe4), ...cjkTailPair]))).toBe(true)

    // 2. 合法 CJK + 中文标点 U+3001..U+303F (e3 80 81..bf，置于偶索引避免 b1=0x80) -> isCjkPunct 第一段命中
    expect(
      detectGarbledTextFault(encodeGbkCjkBytes(pairToCjk, [...cjkAscii, 0xe3, 0x80, tailB1, 0x41, ...cjkAscii])),
    ).toBe(true)

    // 3. 合法 CJK + 全角标点 U+FF01..U+FF3F (ef bc 81..bf) -> isCjkPunct 第二段命中
    const fullwidthPunctPair = findAnyPair(pairToCjk, (b1) => b1 === 0xbc, (b2) => b2 >= 0x81 && b2 <= 0xbf)
    expect(detectGarbledTextFault(encodeGbkCjkBytes(pairToCjk, [...leadCjkThen(0xef), ...fullwidthPunctPair]))).toBe(
      true,
    )

    // 4. 合法 CJK + 可打印 ASCII 'A' (0x41) 重复 3 次 (12 字节) -> b0 <= 0x7f 与 isPrintableAscii 命中
    expect(detectGarbledTextFault(encodeGbkCjkBytes(pairToCjk, [...cjkAscii, ...cjkAscii, ...cjkAscii]))).toBe(true)

    // 5. 合法 UTF-8 但含非 CJK/标点/ASCII 字符 -> isDecodedCjkOrPrintable 返回 false
    // 5a. U+2040..U+2FFF (e2 81..bf 80..bf): cp < 0x3000
    const u2xxxPair = findAnyPair(pairToCjk, (b1) => b1 >= 0x81 && b1 <= 0xbf, (b2) => b2 >= 0x80 && b2 <= 0xbf)
    expect(detectGarbledTextFault(encodeGbkCjkBytes(pairToCjk, [...leadCjkThen(0xe2), ...u2xxxPair]))).toBe(false)
    // 5b. U+3040..U+33FF (e3 81..8f 80..bf): 0x303f < cp < 0x4e00
    const kanaPair = findAnyPair(pairToCjk, (b1) => b1 >= 0x81 && b1 <= 0x8f, (b2) => b2 >= 0x80 && b2 <= 0xbf)
    expect(detectGarbledTextFault(encodeGbkCjkBytes(pairToCjk, [...leadCjkThen(0xe3), ...kanaPair]))).toBe(false)
    // 5c. U+FF60..U+FF7F (ef bd a0..bf): cp > 0xff5e
    const halfwidthPair = findAnyPair(pairToCjk, (b1) => b1 === 0xbd, (b2) => b2 >= 0xa0 && b2 <= 0xbf)
    expect(detectGarbledTextFault(encodeGbkCjkBytes(pairToCjk, [...leadCjkThen(0xef), ...halfwidthPair]))).toBe(false)
    // 5d. 合法 2 字节 U+0080..U+00BF (c2 80..bf): b0 in 0xc2..0xdf valid, cp > 0x7e -> false
    const c2Valid = findLeadPairForCjk(pairToCjk, 0xc2, [0x80, 0xbf])
    expect(detectGarbledTextFault(encodeGbkCjkBytes(pairToCjk, [...cjkAscii, ...c2Valid]))).toBe(false)

    // 6. 2 字节序列非法分支 (0xc2..0xdf)
    // 6a. 截断 (i + 1 >= bytes.length)
    const pairAdC2 = findAnyPair(pairToCjk, (b1) => b1 >= 0x81 && b1 <= 0xbf, (b2) => b2 === 0xc2)
    expect(detectGarbledTextFault(encodeGbkCjkBytes(pairToCjk, [0xe4, 0xb8, ...pairAdC2, ...pairAdC2]))).toBe(false)
    // 6b. b1 < 0x80
    const c2Low = findLeadPairForCjk(pairToCjk, 0xc2, [0x40, 0x7e])
    expect(detectGarbledTextFault(encodeGbkCjkBytes(pairToCjk, [...cjkAscii, ...c2Low]))).toBe(false)
    // 6c. b1 > 0xbf
    const c2High = findLeadPairForCjk(pairToCjk, 0xc2, [0xc0, 0xfe])
    expect(detectGarbledTextFault(encodeGbkCjkBytes(pairToCjk, [...cjkAscii, ...c2High]))).toBe(false)

    // 7. 3 字节序列分支 (0xe0..0xef)
    // 7a. 截断 (i + 2 >= bytes.length)
    expect(detectGarbledTextFault(encodeGbkCjkBytes(pairToCjk, [...cjkAscii, 0xe4, 0xb8]))).toBe(false)
    // 7b. b0 === 0xe0: b1 < 0xa0, b1 > 0xbf, 合法 b1 in 0xa0..0xbf (U+0800 非 CJK)
    const pE0 = findAnyPair(pairToCjk, (b1) => b1 >= 0x81 && b1 <= 0xbf, (b2) => b2 === 0xe0)
    const b1BelowA0 = findAnyPair(pairToCjk, (b1) => b1 >= 0x81 && b1 <= 0x9f, (b2) => b2 >= 0x80 && b2 <= 0xbf)
    const b1AboveBf = findAnyPair(pairToCjk, (b1) => b1 >= 0xc0 && b1 <= 0xfe, (b2) => b2 >= 0x80 && b2 <= 0xbf)
    const b1InA0Bf = findAnyPair(pairToCjk, (b1) => b1 >= 0xa0 && b1 <= 0xbf, (b2) => b2 >= 0x80 && b2 <= 0xbf)
    expect(detectGarbledTextFault(encodeGbkCjkBytes(pairToCjk, [0xe4, 0xb8, ...pE0, ...b1BelowA0]))).toBe(false)
    expect(detectGarbledTextFault(encodeGbkCjkBytes(pairToCjk, [0xe4, 0xb8, ...pE0, ...b1AboveBf]))).toBe(false)
    expect(detectGarbledTextFault(encodeGbkCjkBytes(pairToCjk, [0xe4, 0xb8, ...pE0, ...b1InA0Bf]))).toBe(false)

    // 7c. b0 === 0xed: b1 < 0x80 (12 字节使 0xed 位于偶索引 4), b1 > 0x9f, 合法 b1 in 0x80..0x9f (韩文 U+D000 非 CJK)
    const edLow = findLeadPairForCjk(pairToCjk, 0xed, [0x40, 0x7e])
    expect(
      detectGarbledTextFault(encodeGbkCjkBytes(pairToCjk, [...cjkAscii, ...edLow, ...pad, ...pad, ...pad])),
    ).toBe(false)
    const pEd = findAnyPair(pairToCjk, (b1) => b1 >= 0x81 && b1 <= 0xbf, (b2) => b2 === 0xed)
    const b1In809f = findAnyPair(pairToCjk, (b1) => b1 >= 0x81 && b1 <= 0x9f, (b2) => b2 >= 0x80 && b2 <= 0xbf)
    expect(detectGarbledTextFault(encodeGbkCjkBytes(pairToCjk, [0xe4, 0xb8, ...pEd, ...b1InA0Bf]))).toBe(false)
    expect(detectGarbledTextFault(encodeGbkCjkBytes(pairToCjk, [0xe4, 0xb8, ...pEd, ...b1In809f]))).toBe(false)

    // 7d. 普通 3 字节 b0: b1 < 0x80, b1 > 0xbf, b2 < 0x80, b2 > 0xbf
    const e4Low = findLeadPairForCjk(pairToCjk, 0xe4, [0x40, 0x7e])
    const e4High = findLeadPairForCjk(pairToCjk, 0xe4, [0xc0, 0xfe])
    expect(detectGarbledTextFault(encodeGbkCjkBytes(pairToCjk, [...e4Low, ...pad, ...pad]))).toBe(false)
    expect(detectGarbledTextFault(encodeGbkCjkBytes(pairToCjk, [...e4High, ...pad, ...pad]))).toBe(false)
    const pE4 = findAnyPair(pairToCjk, (b1) => b1 >= 0x81 && b1 <= 0xbf, (b2) => b2 === 0xe4)
    const b2Low = findAnyPair(pairToCjk, (b1) => b1 >= 0x81 && b1 <= 0xbf, (b2) => b2 >= 0x40 && b2 <= 0x7e)
    const b2High = findAnyPair(pairToCjk, (b1) => b1 >= 0x81 && b1 <= 0xbf, (b2) => b2 >= 0xc0 && b2 <= 0xfe)
    expect(detectGarbledTextFault(encodeGbkCjkBytes(pairToCjk, [0xe4, 0xb8, ...pE4, ...b2Low]))).toBe(false)
    expect(detectGarbledTextFault(encodeGbkCjkBytes(pairToCjk, [0xe4, 0xb8, ...pE4, ...b2High]))).toBe(false)

    // 8. 4 字节序列分支 (0xf0..0xf4)
    const pF0 = findAnyPair(pairToCjk, (b1) => b1 >= 0x81 && b1 <= 0xbf, (b2) => b2 === 0xf0)
    const b1Below90 = findAnyPair(pairToCjk, (b1) => b1 >= 0x81 && b1 <= 0x8f, (b2) => b2 >= 0x80 && b2 <= 0xbf)
    const b1In90Bf = findAnyPair(pairToCjk, (b1) => b1 >= 0x90 && b1 <= 0xbf, (b2) => b2 >= 0x80 && b2 <= 0xbf)
    // 8a. 截断 (i + 3 >= bytes.length)
    expect(detectGarbledTextFault(encodeGbkCjkBytes(pairToCjk, [0xe4, 0xb8, ...pF0, ...b1In90Bf]))).toBe(false)
    // 8b. b0 === 0xf0: b1 < 0x90, b1 > 0xbf, 合法
    expect(
      detectGarbledTextFault(encodeGbkCjkBytes(pairToCjk, [0xe4, 0xb8, ...pF0, ...b1Below90, ...pad, ...pad, ...pad])),
    ).toBe(false)
    expect(
      detectGarbledTextFault(encodeGbkCjkBytes(pairToCjk, [0xe4, 0xb8, ...pF0, ...b1AboveBf, ...pad, ...pad, ...pad])),
    ).toBe(false)
    expect(
      detectGarbledTextFault(
        encodeGbkCjkBytes(pairToCjk, [0xe4, 0xb8, ...pF0, ...b1In90Bf, tailB1, 0x41, ...cjkAscii]),
      ),
    ).toBe(false)

    // 8c. b0 === 0xf4: b1 < 0x80 (偶索引 4), b1 > 0x8f, 合法 b1 in 0x81..0x8f
    const f4Low = findLeadPairForCjk(pairToCjk, 0xf4, [0x40, 0x7e])
    const pF4 = findAnyPair(pairToCjk, (b1) => b1 >= 0x81 && b1 <= 0xbf, (b2) => b2 === 0xf4)
    expect(
      detectGarbledTextFault(encodeGbkCjkBytes(pairToCjk, [...cjkAscii, ...f4Low, ...pad, ...pad, ...pad])),
    ).toBe(false)
    expect(
      detectGarbledTextFault(encodeGbkCjkBytes(pairToCjk, [0xe4, 0xb8, ...pF4, ...b1In90Bf, ...pad, ...pad, ...pad])),
    ).toBe(false)
    expect(
      detectGarbledTextFault(
        encodeGbkCjkBytes(pairToCjk, [0xe4, 0xb8, ...pF4, ...b1Below90, tailB1, 0x41, ...cjkAscii]),
      ),
    ).toBe(false)

    // 8d. b0 in 0xf1..0xf3: b1 < 0x80, b1 > 0xbf, b2 < 0x80, b2 > 0xbf, b3 < 0x80, b3 > 0xbf, 全合法
    const f1Low = findLeadPairForCjk(pairToCjk, 0xf1, [0x40, 0x7e])
    const f1ValidB1 = findLeadPairForCjk(pairToCjk, 0xf1, [0x80, 0xbf])
    const pF1 = findAnyPair(pairToCjk, (b1) => b1 >= 0x81 && b1 <= 0xbf, (b2) => b2 === 0xf1)
    const b3High = findAnyPair(pairToCjk, (b1) => b1 >= 0xc0 && b1 <= 0xfe, (b2) => b2 === 0x41)
    expect(
      detectGarbledTextFault(encodeGbkCjkBytes(pairToCjk, [...cjkAscii, ...f1Low, ...pad, ...pad, ...pad])),
    ).toBe(false)
    expect(
      detectGarbledTextFault(encodeGbkCjkBytes(pairToCjk, [0xe4, 0xb8, ...pF1, ...b1AboveBf, ...pad, ...pad, ...pad])),
    ).toBe(false)
    expect(
      detectGarbledTextFault(encodeGbkCjkBytes(pairToCjk, [0xe4, 0xb8, ...pF1, ...b2Low, ...pad, ...pad, ...pad])),
    ).toBe(false)
    expect(
      detectGarbledTextFault(encodeGbkCjkBytes(pairToCjk, [0xe4, 0xb8, ...pF1, ...b2High, ...pad, ...pad, ...pad])),
    ).toBe(false)
    expect(
      detectGarbledTextFault(
        encodeGbkCjkBytes(pairToCjk, [...cjkAscii, ...f1ValidB1, ...b2Low, ...pad, ...pad]),
      ),
    ).toBe(false)
    expect(
      detectGarbledTextFault(encodeGbkCjkBytes(pairToCjk, [0xe4, 0xb8, ...pF1, ...b1Below90, ...b3High, ...pad, ...pad])),
    ).toBe(false)
    expect(
      detectGarbledTextFault(
        encodeGbkCjkBytes(pairToCjk, [0xe4, 0xb8, ...pF1, ...b1Below90, tailB1, 0x41, ...cjkAscii]),
      ),
    ).toBe(false)

    // 9. 非法首字节 (b0 in 0x80..0xc1 与 b0 > 0xf4) -> return false (L502)
    const p81 = findAnyPair(pairToCjk, (b1) => b1 >= 0x81 && b1 <= 0xbf, (b2) => b2 === 0x81)
    const pF5 = findAnyPair(pairToCjk, (b1) => b1 >= 0x81 && b1 <= 0xbf, (b2) => b2 === 0xf5)
    expect(detectGarbledTextFault(encodeGbkCjkBytes(pairToCjk, [0xe4, 0xb8, ...p81, ...pad]))).toBe(false)
    expect(detectGarbledTextFault(encodeGbkCjkBytes(pairToCjk, [0xe4, 0xb8, ...pF5, ...pad]))).toBe(false)
  })

  it("degrades gracefully when TextDecoder('gbk') throws Error or non-Error", async () => {
    const OriginalTextDecoder = globalThis.TextDecoder
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      vi.resetModules()
      class ThrowingErrorDecoder {
        constructor(label?: string) {
          if (label === "gbk") throw new Error("icu-gbk-missing")
        }
      }
      globalThis.TextDecoder = ThrowingErrorDecoder as unknown as typeof TextDecoder
      const mod1 = await import("./document-quality-gate")
      expect(mod1.detectGarbledTextFault("林深踏入荒原")).toBe(false)
      expect(warnSpy).toHaveBeenCalledWith(
        "[DocumentQualityGate] gbk TextDecoder unavailable, falling back to empty map",
        { error: "icu-gbk-missing" },
      )

      vi.resetModules()
      class ThrowingStringDecoder {
        constructor(label?: string) {
          if (label === "gbk") throw "raw-gbk-err"
        }
      }
      globalThis.TextDecoder = ThrowingStringDecoder as unknown as typeof TextDecoder
      const mod2 = await import("./document-quality-gate")
      expect(mod2.detectGarbledTextFault("风雪扑面而来")).toBe(false)
      expect(warnSpy).toHaveBeenCalledWith(
        "[DocumentQualityGate] gbk TextDecoder unavailable, falling back to empty map",
        { error: "raw-gbk-err" },
      )
    } finally {
      globalThis.TextDecoder = OriginalTextDecoder
      warnSpy.mockRestore()
      vi.resetModules()
    }
  })
})
