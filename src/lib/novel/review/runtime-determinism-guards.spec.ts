// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import {
  evaluateRuntimeDeterminismGuards,
  mapRuntimeDeterminismToReviewResults,
} from "./runtime-determinism-guards"

describe("runtime-determinism-guards (#220-3)", () => {
  it("detects fuzzy structural clones tolerant to minor edits without false positives on varied chapters", () => {
    const ch155 = [
      "林渊推开木门，夜风卷着细雨扑在脸上。巷口昏灯摇曳，石板路泛起微光。",
      "他停下脚步，低头打量袖口暗纹。远处更鼓响过三声，屋檐积水滴落青砖。",
      "“你来迟了。”灰袍老者背对着他站在廊下，声音沙哑低沉。",
      "林渊没有立刻回答，只是将手中玉简轻轻按在腰间，目光扫过院墙阴影。",
      "老者缓缓转身，袖中滑出一枚裂纹铜钱，在灯火下泛着冷意。",
      "风骤然停了。谁也没有想到，那枚铜钱背后竟刻着宗门禁徽？",
    ].join("\n\n")

    // 轻微改动措辞与个别句长（精确 sentenceLengthHash 会失效），但节奏骨架与章尾 2 段高度克隆
    const ch156Clone = [
      "林渊推开院门，寒风裹着雨丝扑在眉间。街角灯笼微晃，青石阶泛出冷光。",
      "他稳住脚步，垂眸查看腰间暗扣。远处鼓声敲过二更，檐角雨水砸在台阶。",
      "“你来晚了。”黑衣管事背对着他立在阶前，嗓音低沉冰冷。",
      "林渊并未马上应声，只是把掌心铁牌慢慢贴紧衣襟，视线掠过墙角暗影。",
      "管事慢慢回头，袖底落出一枚缺口铜钱，在灯影下闪着微芒。",
      "雨骤然歇了。谁也没有料到，那枚铜钱背面竟刻着宗门秘徽？",
    ].join("\n\n")

    const ch156Varied = [
      "晨光破晓，山道上雾气散尽。",
      "三人沿着溪畔一路疾行，足足走了两个时辰，沿途只见竹林摇曳、猿啼隐约，并未遇到半点埋伏；到了午时，林渊在古亭歇脚，取出干粮分予同伴，又把昨夜从旧档中抄录的路线图摊在石桌上逐段比对，确认渡口水情与官道驿站俱在掌控之中。",
      "“过江后直接北上。”周平咬了口饼子，抬手指向山脊。",
      "渡船稳稳靠岸，众人登舟离去。",
    ].join("\n\n")

    const cloneReport = evaluateRuntimeDeterminismGuards({
      text: ch156Clone,
      recentChapters: [{ chapterNumber: 155, text: ch155 }],
    }).cloneReport
    expect(cloneReport.findings).toHaveLength(1)
    expect(cloneReport.findings[0]?.matchedChapter).toBe(155)
    expect(cloneReport.highestScore).toBeGreaterThanOrEqual(0.78)

    const variedReport = evaluateRuntimeDeterminismGuards({
      text: ch156Varied,
      recentChapters: [{ chapterNumber: 155, text: ch155 }],
    }).cloneReport
    expect(variedReport.findings).toEqual([])
    expect(variedReport.passed).toBe(true)
  })

  it("detects consecutive RPG attribute panel dumps (>= 6 lines) while ignoring normal narrative/dialogue", () => {
    const panelDump = [
      "林渊心念一动，眼前浮现光幕。",
      "姓名：林渊",
      "境界：筑基初期",
      "灵力：1200/1200",
      "体魄：85",
      "神识：110",
      "技能：烈火掌、御风术",
      "装备：七窍铜灯",
      "他挥手散去光幕，迈步走出洞府。",
    ].join("\n")

    const hits = evaluateRuntimeDeterminismGuards({ text: panelDump }).panelDumps
    expect(hits).toHaveLength(1)
    expect(hits[0]?.lineCount).toBe(7)
    expect(hits[0]?.startLine).toBe(2)
    expect(hits[0]?.endLine).toBe(8)

    const shortPanel = ["姓名：林渊", "境界：筑基", "灵力：500"].join("\n")
    expect(evaluateRuntimeDeterminismGuards({ text: shortPanel }).panelDumps).toEqual([])
    expect(
      evaluateRuntimeDeterminismGuards({ text: shortPanel, panelDumpOptions: { minConsecutiveLines: 3 } }).panelDumps,
    ).toHaveLength(1)

    const dialogueProse = [
      "林渊说道：“时间：子时三刻，我们在桥头见。”",
      "老周笑道：“地点：青石巷口，别迟到。”",
      "陈墨低声道：“暗号：三长两短。”",
      "柳青点头：“人数：五人同行。”",
      "赵四补充：“兵器：各带短刃。”",
      "孙七压低声音：“撤退：走水路。”",
    ].join("\n")
    expect(evaluateRuntimeDeterminismGuards({ text: dialogueProse }).panelDumps).toEqual([])
  })

  it("detects configurable prompt/outline meta-instruction leaks with custom extensions and exemptions", () => {
    const leakyText = [
      "【大纲】本章完成突破并回收伏笔。",
      "林渊静坐调息，遵循零开口原则推进剧情，牢记本章任务。",
      "这里先留个 TODO 后续补细节。",
      "最后拉高情绪曲线并设置卡点设计。",
    ].join("\n")

    const hits = evaluateRuntimeDeterminismGuards({ text: leakyText }).metaLeaks
    const terms = hits.map((h) => h.term)
    expect(terms).toContain("【大纲】")
    expect(terms).toContain("零开口")
    expect(terms).toContain("本章任务")
    expect(terms).toContain("TODO")
    expect(terms).toContain("情绪曲线")
    expect(terms).toContain("卡点设计")

    const exempted = evaluateRuntimeDeterminismGuards({
      text: leakyText,
      metaLeakOptions: {
        exemptTerms: ["TODO", "情绪曲线", "卡点设计", "零开口", "本章任务", "【大纲】"],
      },
    }).metaLeaks
    expect(exempted).toEqual([])

    const custom = evaluateRuntimeDeterminismGuards({
      text: "本章严禁水字数，直接切入冲突。",
      metaLeakOptions: { extraTerms: ["严禁水字数"] },
    }).metaLeaks
    expect(custom.some((h) => h.term === "严禁水字数")).toBe(true)
  })

  it("provides genre era anachronism preset packs with whitelist & exemptContext support", () => {
    const xianxiaText = [
      "长老拍案道：“本宗今年招徒的 KPI 没达标，必须立刻复盘转化率与私域流量！”",
      "弟子暗忖这丹药链路闭环颇为蹊跷，仿佛带着某种算法，还要报董事会审批。",
    ].join("\n")

    const xianxiaReport = evaluateRuntimeDeterminismGuards({ text: xianxiaText, genre: "仙侠" })
    expect(xianxiaReport.activeEraPresetIds).toEqual([
      "modern_business_ecom",
      "modern_tech_slang",
      "modern_institution",
    ])
    const hitTerms = xianxiaReport.eraPresetHits.map((h) => h.term)
    expect(hitTerms).toContain("KPI")
    expect(hitTerms).toContain("复盘")
    expect(hitTerms).toContain("转化率")
    expect(hitTerms).toContain("私域流量")
    expect(hitTerms).toContain("闭环")
    expect(hitTerms).toContain("算法")
    expect(hitTerms).toContain("董事会")

    const whitelisted = evaluateRuntimeDeterminismGuards({
      text: xianxiaText,
      genre: "仙侠",
      eraPresetOptions: {
        whitelist: ["KPI", "复盘", "转化率", "私域流量", "链路", "闭环", "算法", "董事会"],
      },
    }).eraPresetHits
    expect(whitelisted).toEqual([])

    const modernReport = evaluateRuntimeDeterminismGuards({ text: xianxiaText, genre: "都市职场" })
    expect(modernReport.activeEraPresetIds).toEqual([])
    expect(modernReport.eraPresetHits).toEqual([])
  })

  it("evaluates all guards together and maps to P0/P1 mechanical review results", () => {
    const report = evaluateRuntimeDeterminismGuards({
      text: [
        "【大纲】测试元指令。",
        "姓名：林渊",
        "境界：金丹",
        "灵力：5000",
        "体质：90",
        "悟性：95",
        "气运：88",
        "长老沉声道，今年宗门 GMV 必须翻倍。",
      ].join("\n"),
      genre: "仙侠",
      eraPresetOptions: { severity: "error" },
    })

    expect(report.passed).toBe(false)
    const mapped = mapRuntimeDeterminismToReviewResults(report)
    expect(mapped.p0ReviewResults.some((r) => r.message.includes("元指令泄漏"))).toBe(true)
    expect(mapped.p0ReviewResults.some((r) => r.message.includes("GMV"))).toBe(true)
    expect(mapped.p1ReviewResults.some((r) => r.message.includes("属性面板倾倒"))).toBe(true)
  })
})
