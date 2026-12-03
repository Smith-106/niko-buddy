import { describe, expect, it, vi } from "vitest"
import {
  runDocumentQualityGate,
  runDocumentQualityGateWithSidecar,
  type PaddleOcrSidecarHook,
} from "./document-quality-gate"

describe("document-quality-gate (MOD-14 零 LLM 摄取质量门控)", () => {
  it("剥离 >=90% 跨页重复页眉页脚及归一化页码，同时保留章节标题", () => {
    const pages = [
      "某某文学城 VIP 专享\n第一章 风起\n林深踏入荒原，风雪扑面而来，远处的山峦若隐若现。\n第 1 页 / 共 4 页",
      "某某文学城 VIP 专享\n荒原上的脚印延伸到废弃驿站前，门环锈迹斑斑。\n第 2 页 / 共 4 页",
      "某某文学城 VIP 专享\n第二章 夜话\n火光在破窗内摇曳，老人递来一碗热茶。\n第 3 页 / 共 4 页",
      "某某文学城 VIP 专享\n风雪夜归人带来一封没有署名的密信。\n第 4 页 / 共 4 页",
    ]
    const res = runDocumentQualityGate(pages.join("\f"))
    expect(res.pageCount).toBe(4)
    expect(res.headerFooterRemovedCount).toBe(8)
    expect(res.cleanedText).not.toContain("某某文学城 VIP 专享")
    expect(res.cleanedText).not.toContain("第 1 页")
    expect(res.cleanedText).toContain("第一章 风起")
    expect(res.cleanedText).toContain("第二章 夜话")
    expect(res.ocrRecommended).toBe(false)
    expect(res.warnings.some((w) => w.includes("页眉/页脚"))).toBe(true)
  })

  it("清理盗版站水印、版权声明及含隐形 Bidi/Tag 水印的陷阱行", () => {
    const raw = [
      "第一章 初入",
      "天才一秒记住本站地址：https://www.biquge-example.com 手机版阅读网址",
      "\u202E\u{E0041}\u{E0042}",
      "盗版防抓取\u200E www.pirate-book.cn",
      "少年推开石门，看见古碑上刻着一行模糊小字。",
      "Copyright © 2026 Example Press. All Rights Reserved.",
    ].join("\n")

    const res = runDocumentQualityGate(raw)
    expect(res.watermarkRemovedCount).toBe(4)
    expect(res.invisibleCharsStripped).toBeGreaterThanOrEqual(3)
    expect(res.cleanedText).toContain("第一章 初入")
    expect(res.cleanedText).toContain("少年推开石门")
    expect(res.cleanedText).not.toContain("biquge-example")
    expect(res.cleanedText).not.toContain("Copyright")
    expect(res.warnings.some((w) => w.includes("水印"))).toBe(true)
  })

  it("识别空白与低密度扫描页并推荐 OCR（默认不触发外部 sidecar）", async () => {
    const scannedDoc = ["   ", "12", "[scan]", "正常页面有足够多的中文叙事正文内容供阅读和检测。"].join("\f")
    const invokeOcr = vi.fn<PaddleOcrSidecarHook["invokeOcr"]>()

    const syncRes = runDocumentQualityGate(scannedDoc)
    expect(syncRes.ocrRecommended).toBe(true)
    expect(syncRes.emptyPageIndices).toEqual([0])
    expect(syncRes.lowDensityPageIndices).toEqual([1, 2])
    expect(syncRes.affectedPageIndices).toEqual([0, 1, 2])
    expect(syncRes.diagnosisMessage).toContain("PaddleOCR")
    expect(syncRes.ocrInvoked).toBe(false)

    // 仅注入 hook 但 runOcrIfRecommended 未显式开启时保持休眠
    const dormantRes = await runDocumentQualityGateWithSidecar(scannedDoc, {
      ocrSidecar: { invokeOcr },
    })
    expect(invokeOcr).not.toHaveBeenCalled()
    expect(dormantRes.ocrInvoked).toBe(false)
  })

  it("显式启用 runOcrIfRecommended 时调用外部 PaddleOCR sidecar 回填并消除告警", async () => {
    const scannedDoc = ["   ", "   "].join("\f")
    const invokeOcr = vi.fn<PaddleOcrSidecarHook["invokeOcr"]>(async () => ({
      engine: "paddleocr-v4",
      pages: [
        "第一章 扫描修复\n第一页通过外部识别还原了完整的中文正文段落。",
        "第二页也成功识别出清晰的对话与环境描写内容，满足长度要求。",
      ],
    }))

    const res = await runDocumentQualityGateWithSidecar(scannedDoc, {
      sourcePath: "E:/books/scan.pdf",
      ocrSidecar: { invokeOcr },
      runOcrIfRecommended: true,
    })

    expect(invokeOcr).toHaveBeenCalledTimes(1)
    expect(invokeOcr).toHaveBeenCalledWith({
      sourcePath: "E:/books/scan.pdf",
      pageIndices: [0, 1],
      pages: ["", ""],
    })
    expect(res.ocrInvoked).toBe(true)
    expect(res.ocrEngine).toBe("paddleocr-v4")
    expect(res.ocrRecommended).toBe(false)
    expect(res.cleanedText).toContain("第一章 扫描修复")
  })
})
