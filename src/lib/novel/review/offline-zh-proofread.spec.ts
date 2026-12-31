// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import { pinyin } from "pinyin-pro"
import {
  ERA_FORBIDDEN_WORD_PACKS,
  detectHomophoneCanonTypos,
  runOfflineZhProofread,
  scanPlaceholderJumpTable,
  type PinyinResolver,
} from "./offline-zh-proofread"

const realPinyinResolver: PinyinResolver = (segment: string): string[] =>
  pinyin(segment, { toneType: "none", type: "array" })

describe("offline-zh-proofread (#198.1)", () => {
  it("标点配对检测：识别缺失闭引号、多余闭括号、未闭合书名号，正常嵌套零误报", () => {
    const clean = "“他说：「无妨（只是皮外伤）」，接着翻开《青云剑诀》。”"
    const cleanReport = runOfflineZhProofread(clean)
    expect(cleanReport.countsByCategory.punctuation).toBe(0)

    const broken = "“今夜风急，不必留手。\n他合上《残卷，冷笑一声）”"
    const report = runOfflineZhProofread(broken)
    const punctIssues = report.issues.filter((i) => i.category === "punctuation")
    expect(punctIssues.length).toBeGreaterThanOrEqual(2)
    expect(punctIssues.some((i) => i.ruleCode === "PUNCT_UNCLOSED" && i.matchedText === "《")).toBe(true)
    expect(punctIssues.some((i) => i.ruleCode === "PUNCT_UNMATCHED_CLOSE" && i.matchedText === "）")).toBe(true)
    expect(punctIssues.every((i) => i.replaceable === false)).toBe(true)
  })

  it("的/得/地常见误用：精准定位到单字并给出替换建议，且不误报合法词", () => {
    const text = "他慢慢的说：“这匹马跑的飞快，可我得声音已经哑了，气地发抖。”\n我得走了，他早已得手。"
    const report = runOfflineZhProofread(text)
    const deIssues = report.issues.filter((i) => i.category === "de_di_de")

    expect(deIssues).toHaveLength(4)
    expect(deIssues.map((i) => `${i.matchedText}->${i.suggestion}`)).toEqual([
      "的->地",
      "的->得",
      "得->的",
      "地->得",
    ])
    for (const issue of deIssues) {
      expect(issue.replaceable).toBe(true)
      expect(text.slice(issue.start, issue.end)).toBe(issue.matchedText)
    }
    // “我得走了”“得手”位于第二行，不应产生任何误报
    const safeLineStart = text.indexOf("我得走了")
    expect(deIssues.every((i) => i.end <= safeLineStart)).toBe(true)
  })

  it("高频叠字检测：识别虚词二连与非拟声三连，放行合法叠词与拟声词", () => {
    const text = "山风的的吹过，他了了点头，口中说说说个不停。\n他哈哈哈大笑，此事最终不了了之，只能慢慢前行。"
    const report = runOfflineZhProofread(text)
    const repeatIssues = report.issues.filter((i) => i.category === "repeated_char")

    expect(repeatIssues.map((i) => `${i.matchedText}->${i.suggestion}`)).toEqual([
      "的的->的",
      "了了->了",
      "说说说->说",
    ])
    expect(repeatIssues.every((i) => i.replaceable)).toBe(true)
  })

  it("时代违和词包：古风/仙侠/民国按题材区分且遵守英文词边界", () => {
    expect(ERA_FORBIDDEN_WORD_PACKS.map((p) => p.id)).toEqual([
      "none",
      "gufeng",
      "xianxia",
      "minguo",
    ])

    const sample = "他掏出手机看了眼时间，十分钟后逻辑清晰地坐进汽车，喝着咖啡，打开高铁时刻表，顺便读了本 book 和 email。"
    const gufeng = runOfflineZhProofread(sample, { eraPack: "gufeng" })
    const gufengTerms = gufeng.issues
      .filter((i) => i.category === "era_forbidden")
      .map((i) => i.matchedText)
    expect(gufengTerms).toEqual(["手机", "分钟", "逻辑", "汽车", "咖啡"])

    const minuteIssue = gufeng.issues.find((i) => i.matchedText === "分钟")
    expect(minuteIssue?.suggestion).toBe("片刻")
    expect(minuteIssue?.replaceable).toBe(true)
    const phoneIssue = gufeng.issues.find((i) => i.matchedText === "手机")
    expect(phoneIssue?.suggestion).toBeUndefined()
    expect(phoneIssue?.replaceable).toBe(false)

    // 民国允许汽车与咖啡，但拦截手机与高铁；且不把 book / email 误报为 OK / AI
    const minguo = runOfflineZhProofread(sample, { eraPack: "minguo" })
    const minguoTerms = minguo.issues
      .filter((i) => i.category === "era_forbidden")
      .map((i) => i.matchedText)
    expect(minguoTerms).toEqual(["手机", "高铁"])

    const noneReport = runOfflineZhProofread(sample, { eraPack: "none" })
    expect(noneReport.countsByCategory.era_forbidden).toBe(0)
  })

  it("[待补]/[TK]/TODO 跳表：完整提取行号列号、备注并标定导出阻断状态", () => {
    const text = [
      "第一段正文正常描写。",
      "此处插入招式对拼 [待补：补齐三招剑势细节] 后收剑。",
      "旁白过渡 【待补】 与 [TK] 场景转场。",
      "TODO: 核对前文灵石余额",
    ].join("\n")

    const table = scanPlaceholderJumpTable(text)
    expect(table).toHaveLength(4)
    expect(table.map((e) => e.marker)).toEqual([
      "[待补：补齐三招剑势细节]",
      "【待补】",
      "[TK]",
      "TODO: 核对前文灵石余额",
    ])
    expect(table[0]!.note).toBe("补齐三招剑势细节")
    expect(table[0]!.line).toBe(2)
    expect(table[3]!.line).toBe(4)

    const report = runOfflineZhProofread(text)
    expect(report.hasBlockingPlaceholders).toBe(true)
    expect(report.placeholders).toHaveLength(4)
    expect(report.countsByCategory.placeholder).toBe(4)
    expect(report.gatePolicy).toEqual({
      priority: "P2",
      overridesConsistencyP0: false,
      autoApplyAllowed: false,
    })

    const cleanReport = runOfflineZhProofread("本章已全部润色定稿，无任何占位标记。")
    expect(cleanReport.hasBlockingPlaceholders).toBe(false)
    expect(cleanReport.placeholders).toHaveLength(0)
  })

  it("正典同音与编辑距离<=1纠错：命中同音人名/地名及3字单字错写，且放行同正典并存名", () => {
    const canonNames = ["林玄", "林轩", "苏婉清", "青云宗", "玄铁令牌"]
    const text = [
      "林玄与林轩并肩立于山门，苏婉清轻抚长剑。",
      "忽然林悬厉声喝道，苏晚清随手掷出玄铁令排，令青云崇众人齐齐变色。",
    ].join("\n")

    const hits = detectHomophoneCanonTypos(text, {
      canonNames,
      pinyinFn: realPinyinResolver,
    })

    expect(hits.map((h) => `${h.matchedText}->${h.suggestion}:${h.ruleCode}`)).toEqual([
      "林悬->林玄:CANON_HOMOPHONE_TYPO",
      "苏晚清->苏婉清:CANON_HOMOPHONE_TYPO",
      "玄铁令排->玄铁令牌:CANON_HOMOPHONE_TYPO",
      "青云崇->青云宗:CANON_EDIT_DISTANCE_TYPO",
    ])
    // 合法并存正典名“林轩”与正确正典名“林玄”“苏婉清”均不误报
    expect(hits.some((h) => h.matchedText === "林轩")).toBe(false)
    expect(hits.every((h) => h.replaceable)).toBe(true)

    // 即使不传 pinyinFn，编辑距离<=1 的 3+ 字专名仍可检出
    const editOnly = detectHomophoneCanonTypos("青云崇长老手持玄铁令排。", {
      canonNames,
    })
    expect(editOnly.map((h) => `${h.matchedText}->${h.suggestion}`)).toEqual([
      "青云崇->青云宗",
      "玄铁令排->玄铁令牌",
    ])
  })

  it("5000 字长章全规则性能断言：零 LLM 毫秒级（<30ms）完成扫描", () => {
    const paragraph =
      "山雨欲来，青石台阶上水雾弥漫。林玄负手而立，望着远方翻涌的云海，衣袂猎猎作响。" +
      "身侧苏婉清轻声开口：“宗门大比近在咫尺，各方势力暗流涌动，须得早作打算。”\n"
    const repeats = Math.ceil(5200 / paragraph.length)
    const longText =
      paragraph.repeat(repeats) +
      "尾段测试：他慢慢的说，林悬手握玄铁令排，十分钟后抵达青云崇 [待补：补结尾钩子]。"
    expect(longText.length).toBeGreaterThanOrEqual(5000)

    const canonNames = ["林玄", "苏婉清", "青云宗", "玄铁令牌", "太虚剑阁", "长老堂"]
    // 预热一次消除 V8 首次 JIT 与 pinyin-pro 内部表初始化抖动
    runOfflineZhProofread(longText.slice(0, 400), {
      eraPack: "xianxia",
      canonNames,
      pinyinFn: realPinyinResolver,
    })

    const t0 = performance.now()
    const report = runOfflineZhProofread(longText, {
      eraPack: "xianxia",
      canonNames,
      pinyinFn: realPinyinResolver,
    })
    const elapsedMs = performance.now() - t0

    expect(report.charCount).toBeGreaterThanOrEqual(5000)
    expect(report.hasBlockingPlaceholders).toBe(true)
    expect(report.countsByCategory.homophone_canon).toBeGreaterThanOrEqual(3)
    expect(report.countsByCategory.de_di_de).toBeGreaterThanOrEqual(1)
    expect(report.countsByCategory.era_forbidden).toBeGreaterThanOrEqual(1)
    // V8 coverage 插桩 + 共享 CI Runner 并发压力下放宽至 <200ms；普通本地无插桩路径保持 <30ms 硬约束（#217-7）
    const isInstrumentedOrCi =
      Boolean(process.env.CI) ||
      Boolean(process.env.NODE_V8_COVERAGE) ||
      Boolean(process.env.VITEST_COVERAGE) ||
      Boolean(process.env.npm_lifecycle_event?.includes("coverage")) ||
      process.argv.some((arg) => arg.includes("coverage"))
    expect(elapsedMs).toBeLessThan(isInstrumentedOrCi ? 200 : 30)
  })

  it("Issue #209-7 & #208-11: 修复「小的明白」、合法叠词「过过瘾/将将突破」、跨段引号与 2-3 字专名高频误杀", () => {
    // 1) 「小的明白 / 小的清楚 / 小的很清楚」不应误改「小得明白」
    const deReport = runOfflineZhProofread("“小的明白，小的清楚，小的很清楚大人吩咐。”")
    expect(deReport.countsByCategory.de_di_de).toBe(0)

    // 2) 合法叠词「过过瘾」「过过招」「将将突破」「将将好」「的的确确」不误判
    const repeatReport = runOfflineZhProofread(
      "他只想过过瘾、过过招，修为将将突破至筑基期，的的确确险之又险。",
    )
    expect(repeatReport.countsByCategory.repeated_char).toBe(0)

    // 3) GB/T 15834 中文跨段多段连续引号零误报，而真正缺失闭引号仍能检出
    const multiParaQuote = [
      "“第一段话语尚未讲完，继续娓娓道来。",
      "“第二段承接上文说明缘由。",
      "“第三段交代完毕，此处正式收尾。”",
    ].join("\n")
    expect(runOfflineZhProofread(multiParaQuote).countsByCategory.punctuation).toBe(0)

    const unclosedMultiPara = "“第一段未闭合。\n“第二段依然没有闭引号。"
    expect(runOfflineZhProofread(unclosedMultiPara).countsByCategory.punctuation).toBe(1)

    // 4) 2-3 字专名防高频误杀：全异同音日常词（陈实↔辰时/白羽↔百余）与合法简称+动词/衍生后缀（苏婉说/长老们/青云峰）不误报
    const canonNames = ["陈实", "白羽", "苏婉清", "青云宗", "长老堂"]
    const safeProse = "辰时刚过，百余名弟子齐聚青云峰，长老们与苏婉说起了宗门旧事。"
    const falsePositives = detectHomophoneCanonTypos(safeProse, {
      canonNames,
      pinyinFn: realPinyinResolver,
    })
    expect(falsePositives).toEqual([])
  })
})
