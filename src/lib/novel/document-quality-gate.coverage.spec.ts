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
