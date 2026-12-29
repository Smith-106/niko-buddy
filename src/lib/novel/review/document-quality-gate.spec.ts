import { describe, expect, it, vi } from "vitest"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import {
  detectGarbledTextFault,
  detectStage6MetaCommentaryLeak,
  runDocumentQualityGate,
  runDocumentQualityGateWithSidecar,
  type PaddleOcrSidecarHook,
  type Stage6MetaLeakResult,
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

describe("document-quality-gate（P0-2b：Stage 6 元评论/重复章头与 S0012 乱码门）", () => {
  it("源码严格零 @/ 与零 pangu 导入，仅保留 ./normalize-source-text 相对导入", () => {
    const src = readFileSync(resolve(__dirname, "document-quality-gate.ts"), "utf-8")
    const importLines = src.match(/^\s*import\s+[\s\S]*?from\s+["'][^"']+["']/gm) ?? []
    expect(importLines).toHaveLength(1)
    expect(importLines[0]).toContain("../de-ai/normalize-source-text")
    expect(src).not.toMatch(/from\s+["']@\//)
    expect(src).not.toMatch(/from\s+["']pangu["']/)
  })

  it("detectStage6MetaCommentaryLeak 检出 S0002 GCR 元评论、修改说明、AI 自白、^[N] 与 meta request+refusal", () => {
    const s0002Sample = [
      "## GCR 记录",
      "### 批判①",
      "1. 细节需要加强。",
      "### 修订①",
      "### 修订②",
      "## 最终文本（供评审使用）",
      "（本段为两轮 GCR 后封顶生成的最终稿正文。）",
      "潘家园九月的黄昏，纸灰在斜阳里碎碎地浮。",
    ].join("\n")
    const s0002Res: Stage6MetaLeakResult = detectStage6MetaCommentaryLeak(s0002Sample)
    expect(s0002Res.leaked).toBe(true)
    expect(s0002Res.matchedPatterns).toEqual(
      expect.arrayContaining(["## GCR 记录", "### 批判", "### 修订", "## 最终文本", "两轮 GCR 后封顶"]),
    )

    expect(detectStage6MetaCommentaryLeak("以下为润色后的正文：\n夜色沉了下来。").leaked).toBe(true)
    expect(detectStage6MetaCommentaryLeak("以下为修改说明：\n1. 删除套话。").matchedPatterns).toEqual(
      expect.arrayContaining(["修改说明", "以下为修改"]),
    )
    expect(detectStage6MetaCommentaryLeak("已为您润色完毕：\n风吹过走廊。").leaked).toBe(true)
    expect(detectStage6MetaCommentaryLeak("作为AI，我建议此处放慢节奏。").leaked).toBe(true)
    expect(detectStage6MetaCommentaryLeak("[N] 请确认大纲后再生成。").leaked).toBe(true)
    expect(detectStage6MetaCommentaryLeak("请先补充五句话设定，本轮只给任务书不写正文。").matchedPatterns).toContain(
      "meta_request_refusal",
    )
  })

  it("detectStage6MetaCommentaryLeak 检出 S0026 同章重复一级章头（中文与英文 Chapter）", () => {
    const dupCn = [
      "# 第3章 衣角之谜",
      "明远收起湿透的蜀锦衣角，借着残灯细看纹理。",
      "",
      "# 第3章 衣角之谜",
      "明远翻看旧账，在角落找到那只不起眼的铁匣。",
    ].join("\n")
    const resCn = detectStage6MetaCommentaryLeak(dupCn)
    expect(resCn.leaked).toBe(true)
    expect(resCn.matchedPatterns).toContain("duplicate_h1_chapter_heading")

    const dupEn = "# Chapter 3 Dawn\nFirst draft.\n\n# chapter 03 Dawn\nSecond draft."
    expect(detectStage6MetaCommentaryLeak(dupEn).matchedPatterns).toContain("duplicate_h1_chapter_heading")
  })

  it("detectGarbledTextFault 检出 U+FFFD / 控制符 / PUA / UTF-8-GBK 错码与 S0012 断层", () => {
    expect(detectGarbledTextFault("字迹模糊\uFFFD无法辨认。")).toBe(true)
    expect(detectGarbledTextFault("门缝里渗出\u0007一声异响。")).toBe(true)
    expect(detectGarbledTextFault("残留私用区字符\uE012。")).toBe(true)
    expect(detectGarbledTextFault("有一个人，把.地，押在门缝上。")).toBe(true)
    expect(detectGarbledTextFault("cafÃ© 和 donâ€™t 混入正文")).toBe(true)
    expect(detectGarbledTextFault("标题：涓枃 娴嬭瘯")).toBe(true)
    expect(detectGarbledTextFault("出现锟斤拷乱码")).toBe(true)
  })

  it("正常多段小说正文与单章一级标题对元评论与乱码检测均为零误报", () => {
    const cleanChapter = [
      "# 第 3 章 衣角之谜",
      "",
      "那片衣角，明远始终贴身收着。窗外雨势渐收，檐角滴水声隔了很久才落下一声。",
      "",
      "## 子夜书房",
      "",
      "他推开书房虚掩的木门，桌案上的版本 v2.40.0 手记与 1.5 寸铜匣静静躺在月光里，详情……不必多问。",
      "",
      "远处的钟声撞响第三下，他收起⟦LOCK0⟧，在 café and naïve prose 的批注旁写下最后一行字，转身走入夜色。",
    ].join("\n")

    expect(detectStage6MetaCommentaryLeak(cleanChapter)).toEqual({ leaked: false, matchedPatterns: [] })
    expect(detectGarbledTextFault(cleanChapter)).toBe(false)
    expect(detectGarbledTextFault("")).toBe(false)
  })

  it("Issue #194.5c: 锚定“修改说明”至行首/标题/元包装，且豁免西幻/外文译名点号分隔符同时保留真实断层检出", () => {
    // 1) 正文/对白内自然提到“修改说明”不得误判为 LLM 元评论泄漏
    const benignMention = [
      "他递过一张纸条，低声说道：“这份修改说明你先看看，别让外人瞧见。”",
      "桌案上摊着一份修改说明，边角还沾着昨晚未干的墨迹。",
    ].join("\n")
    expect(detectStage6MetaCommentaryLeak(benignMention)).toEqual({ leaked: false, matchedPatterns: [] })

    // 真实行首/标题/加粗/括号包装的“修改说明”仍精准拦截
    expect(detectStage6MetaCommentaryLeak("## 修改说明\n1. 优化节奏").matchedPatterns).toContain("修改说明")
    expect(detectStage6MetaCommentaryLeak("**修改说明**：删除了套话").matchedPatterns).toContain("修改说明")
    expect(detectStage6MetaCommentaryLeak("【修改说明】\n调整了两处对白").matchedPatterns).toContain("修改说明")
    expect(detectStage6MetaCommentaryLeak("修改说明：仅调整局部语序").matchedPatterns).toContain("修改说明")

    // 2) 西幻/外文译名中点替代 ASCII 点号（独立或嵌于中文连续正文中）零误报
    const westernNamesProse = [
      "克莱恩.莫雷蒂推开木门，走入廷根市的浓雾。",
      "他抬头看向阿兹克.艾格斯，顺手递过那枚铜哨。",
      "大厅尽头站着奥黛丽.霍尔和邓恩.史密斯，桌上摆着罗塞尔.古斯塔夫留下的日记。",
      "亚当.斯密与爱德华.埃尔里克的名字刻在碑文上。",
    ].join("\n")
    expect(detectGarbledTextFault(westernNamesProse)).toBe(false)
    expect(detectGarbledTextFault("克莱恩.莫雷蒂")).toBe(false)
    expect(detectGarbledTextFault("阿兹克.艾格斯")).toBe(false)

    // 真实 S0012 中文句内错点断层（含与西幻译名同现的混合文本）仍严格检出
    expect(detectGarbledTextFault("林远攥紧青铜钥匙，他把.地上的信拾起来。")).toBe(true)
    expect(detectGarbledTextFault("林远.推开院门走进房间。")).toBe(true)
    expect(detectGarbledTextFault("门外传来急促的.脚步声。")).toBe(true)
    expect(detectGarbledTextFault("克莱恩.莫雷蒂俯身，把.地上的怀表拾起。")).toBe(true)
  })
})
