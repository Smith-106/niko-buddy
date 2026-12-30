import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import {
  classifySlop,
  normalizeText,
  slopReportToText,
  slopScore,
  detectCharacterActions,
  characterActionsToText,
  overCorrectionReport,
  overCorrectionToText,
  cavityPatternPenalty,
  rollupStyleStats,
  bookStyleStatsToText,
  detectChorusSing,
  countEchoFamily,
  detectSilentStretch,
  auditTier1A1BSubscores,
  verifyProperNounInvariance,
  detectRepeatedParagraphOpenings,
  detectRepetitionAtDistance,
  TIER_1A_AUDIT_WEIGHT,
  TIER_1B_AUDIT_WEIGHT,
  STYLE_STATS_MIN_CHAPTERS,
  type CharacterActionHit,
} from "./mechanical-slop-detector"
import { SUSPICIOUS_HOMOGLYPH_KEYS } from "./normalize-source-text"
import { slopScore as coreSlopScore } from "./mechanical-slop-core"

const NOVEL_DIR = resolve(__dirname)

function readSource(rel: string): string {
  return readFileSync(resolve(NOVEL_DIR, rel), "utf-8")
}

describe("A19 机械层中文 slop 检测器 (借鉴点 #1, 零 LLM 纯正则+算术)", () => {
  it("uses zero LLM calls (A19 机械层硬验证: 无 streamChat/llm-client import 或 await invoke 调用)", () => {
    const src = readSource("mechanical-slop-detector.ts")
    // 无 LLM 调用: 不 import llm-client, 不调用 streamChat, 不走 Tauri invoke。
    // (注释里提到这些词不算 — 只检查实际 import/调用语句)
    expect(src).not.toMatch(/from\s+["']@\/lib\/llm-client["']/)
    expect(src).not.toMatch(/await\s+streamChat\b/)
    expect(src).not.toMatch(/\bawait\s+invoke\b/)
  })

  it("slopScore returns low penalty for varied clean prose (无 slop 词, 句长多样)", () => {
    // 句长多样避免误触 CV 密度惩罚; 无 slop 词命中 → penalty 0。
    const clean = "他推开门，风灌了进来，凉意贴着脚踝往上爬。桌上的茶还温着，茶汤映着窗外的天光，他没动。"
    const report = slopScore(clean)
    expect(report.tier1Hits).toHaveLength(0)
    expect(report.tier2Hits).toHaveLength(0)
    expect(report.tier3Hits).toHaveLength(0)
    expect(report.slopPenalty).toBe(0)
  })

  it("slopScore detects TIER1 banned words (总结腔/解释腔/AI 特征词) with high penalty", () => {
    const content = "显然他是对的。事实上这一切都结束了。仿佛从未发生。"
    const report = slopScore(content)
    // TIER1 命中: 显然, 事实上, 这一切, 仿佛 (4 个词, 各 1 次)
    expect(report.tier1Hits.length).toBeGreaterThanOrEqual(3)
    const tier1Kws = report.tier1Hits.map((h) => h.kw)
    expect(tier1Kws).toContain("显然")
    expect(tier1Kws).toContain("事实上")
    expect(tier1Kws).toContain("这一切")
    // penalty 至少 4*1.5=6 (可能叠加密度惩罚, 不强求精确值)
    expect(report.slopPenalty).toBeGreaterThanOrEqual(6)
  })

  it("slopScore detects TIER2 suspicious words (模板句首/空洞形容) with medium penalty", () => {
    const content = "与此同时他走了。这很复杂。然而但是不过可是都出现。"
    const report = slopScore(content)
    const tier2Kws = report.tier2Hits.map((h) => h.kw)
    expect(tier2Kws).toContain("与此同时")
    expect(tier2Kws).toContain("复杂")
    // 转折词 然而/但是/不过/可是 4 个
    expect(tier2Kws).toContain("然而")
    expect(report.tier2Hits.length).toBeGreaterThanOrEqual(3)
  })

  it("slopScore detects TIER3 filler regex (机械句式 prose cliché)", () => {
    const content = "目光交汇的瞬间，空气仿佛凝固。心中五味杂陈。"
    const report = slopScore(content)
    // TIER3 命中: 目光交汇的瞬间, 空气仿佛凝固 (注意: 仿佛 是 TIER1, 命中 TIER1 也算)
    const tier3Kws = report.tier3Hits.map((h) => h.kw)
    expect(tier3Kws.length).toBeGreaterThanOrEqual(2)
    // TIER1 也命中 仿佛
    expect(report.tier1Hits.some((h) => h.kw === "仿佛")).toBe(true)
  })

  it("slopScore detects mechanical 排比 (既...又... / 不仅...还...)", () => {
    const content = "他既聪明又勤奋，不仅努力还机智。"
    const report = slopScore(content)
    const tier3Kws = report.tier3Hits.map((h) => h.kw)
    expect(tier3Kws.some((k) => k.includes("既"))).toBe(true)
    expect(tier3Kws.some((k) => k.includes("不仅"))).toBe(true)
  })

  it("slopScore counts repeated keyword occurrences (count > 1)", () => {
    // 多句多样文本避免误触 CV 密度惩罚, 孤立 TIER1 命中算术。
    // A3 密度制校准: 短文本命中率天然超高, 用中性叙事稀释至 warn 带验证算术而非绝对值。
    const neutral = [
      "他推开门走了出去，风很大，吹得衣角猎猎作响。",
      "桌上的茶凉了半盏，窗外的天色一点点暗了下去。",
      "他把纸叠好收进口袋，转身下了楼。",
    ].join("")
    const content =
      "显然他是对的，这一点毫无疑问。显然，事实再一次证明。显然，所有人都看错了。" +
      neutral.repeat(28)
    const report = slopScore(content)
    const xianran = report.tier1Hits.find((h) => h.kw === "显然")
    expect(xianran).toBeDefined()
    expect(xianran!.count).toBe(3)
    // 密度制: 稀释后孤立命中应落在 warn 带以下 (不误伤正常叙事中的少量强调词)
    expect(report.slopPenalty).toBeLessThan(8)
    expect(report.slopPenalty).toBeGreaterThanOrEqual(0)
  })

  it("slopScore clamps penalty to 10 (heavy slop)", () => {
    // 大量 TIER1 + TIER3 + 密度惩罚, 超过 10 归 10
    const content =
      "显然事实上这一切似乎仿佛。目光交汇的瞬间空气凝固心中五味杂陈。" +
      "与此同时紧接着就在这时。然而但是不过可是。" +
      "他既聪明又勤奋不仅努力还机智。眼神变得坚定。时间一分一秒过去。"
    const report = slopScore(content)
    expect(report.slopPenalty).toBeLessThanOrEqual(10)
    expect(report.slopPenalty).toBe(10)
  })

  it("slopScore density: low sentenceLengthCV (句长一致 + 句数>=5) adds +2 penalty", () => {
    // 6 句全同长, CV=0 <0.1 且句数>=5 → +2 (中文版 CV 阈值 0.1 + 句数 guard,
    // 避免短文本误罚; 此用例句数够多 + 句长完全一致才触发)。
    const content = "他来了。他走了。他来了。他走了。他来了。他走了。"
    const report = slopScore(content)
    expect(report.sentenceLengthCV).toBeLessThan(0.1)
    expect(report.slopPenalty).toBeGreaterThanOrEqual(2)
  })

  it("slopScore density: high transitionOpenerRatio (段落转折词开头) adds +2 penalty", () => {
    // 每段都转折词开头 → ratio 1.0 > 0.4 → +2
    const content = "然而他来了。\n但是他走了。\n而且他回来了。\n所以他又走了。"
    const report = slopScore(content)
    expect(report.transitionOpenerRatio).toBeGreaterThan(0.4)
    expect(report.slopPenalty).toBeGreaterThanOrEqual(2)
  })

  it("slopScore handles empty content (backward compat, penalty 0)", () => {
    const report = slopScore("")
    expect(report.slopPenalty).toBe(0)
    expect(report.tier1Hits).toHaveLength(0)
  })

  it("classifySlop returns block/warn/clean by penalty threshold (DD-3: >=8/5-8/<5)", () => {
    // clean: penalty 0 (多样句长无 slop)
    expect(classifySlop(slopScore("他推开门，风灌了进来，凉意贴着脚踝。桌上的茶还温着，他没动。"))).toBe("clean")
    // warn: 密度制下用中性叙事稀释 TIER1 命中至 5-7.9 带 (多样句长避免 CV+2 误升 block)
    const neutralWarn = [
      "他推开门走了出去，风很大，吹得衣角猎猎作响。",
      "桌上的茶凉了半盏，窗外的天色一点点暗了下去。",
      "他把纸叠好收进口袋，转身下了楼。",
    ].join("")
    const warnContent =
      "显然他是对的，事实上这一点毫无疑问。这一切似乎早有预兆，他推开门走了出去，风很大，天色已暗。" +
      neutralWarn.repeat(34)
    const warnReport = slopScore(warnContent)
    expect(warnReport.slopPenalty).toBeGreaterThanOrEqual(5)
    expect(warnReport.slopPenalty).toBeLessThan(8)
    expect(classifySlop(warnReport)).toBe("warn")
    // block: penalty >=8 — 大量 slop 词 + 机械句式 (clamp 到 10)
    const blockReport = slopScore("显然事实上这一切似乎仿佛。目光交汇的瞬间空气凝固心中五味杂陈。然而但是不过。眼神变得坚定。时间一分一秒过去。他既聪明又勤奋。")
    expect(blockReport.slopPenalty).toBeGreaterThanOrEqual(8)
    expect(classifySlop(blockReport)).toBe("block")
  })

  it("slopReportToText returns '' for clean report (无命中 + penalty<5)", () => {
    expect(slopReportToText(slopScore("他推开门。风灌进来。"))).toBe("")
  })

  it("slopReportToText renders bullet report with tier hits + penalty for slop content", () => {
    const report = slopScore("显然事实上这一切。目光交汇的瞬间。")
    const text = slopReportToText(report)
    expect(text).toContain("机械 slop 检测")
    expect(text).toContain("penalty")
    expect(text).toContain("强禁用词")
    expect(text).toContain("显然")
    expect(text).toContain("机械句式")
  })

  it("W1-4: slopReportToText 消费 overcorrectionHits 输出反矫枉过正提示", () => {
    const report = slopScore("他停下。风冷。夜深。灯灭。雪落。路断。这或许就是成长的代价。")
    const text = slopReportToText(report)
    expect(text).toContain("反矫枉过正提示")
  })

  it("ISS-20260802-001: detects the deferred Tier 1/2/3 Chinese lexicons", () => {
    const report = slopScore("值得一提的是，不难发现，综上所述，总而言之。赋能抓手依赖底层逻辑和颗粒度。确保这件事至关重要，提供全方位支持。")
    expect(report.tier1Hits.map((hit) => hit.kw)).toEqual(expect.arrayContaining([
      "值得一提的是", "不难发现", "综上所述", "总而言之", "至关重要",
    ]))
    expect(report.tier2Hits.map((hit) => hit.kw)).toEqual(expect.arrayContaining([
      "赋能", "抓手", "底层逻辑", "颗粒度",
    ]))
    expect(report.tier3Hits.map((hit) => hit.kw)).toEqual(expect.arrayContaining([
      "确保", "全方位",
    ]))
    // 「至关重要」已在 TIER1_BANNED 收录，不再在 TIER3_FILLER 双重计分 (#123.1)
    expect(report.tier3Hits.map((hit) => hit.kw)).not.toContain("至关重要")
  })

  it("ISS-20260802-001: ordinary concrete prose does not match the new lexicons", () => {
    const report = slopScore("雨停后，阿青把潮湿的绳子挂在门槛上。炉火噼啪作响，屋里的猫没有抬头。")
    expect(report.tier1Hits).toHaveLength(0)
    expect(report.tier2Hits).toHaveLength(0)
    expect(report.tier3Hits).toHaveLength(0)
  })

  it("QF-v1 E6: detects extended TIER3 Chinese AI mannerisms (bounded subset)", () => {
    const content = [
      "他不禁陷入沉思。",
      "她心中暗道不妙。",
      "嘴角勾起一丝冷笑。",
      "空气中弥漫着紧张。",
      "时间仿佛静止。",
      "他不由自主地后退。",
    ].join("")
    const report = slopScore(content)
    expect(report.tier3Hits.length).toBeGreaterThan(0)
    expect(report.slopPenalty).toBeGreaterThan(0)
  })

  it("QF-v1 E6: extended pattern count is bounded (not full corpus dump)", async () => {
    const { TIER3_EXTENDED_PATTERN_COUNT } = await import("./mechanical-slop-detector")
    expect(TIER3_EXTENDED_PATTERN_COUNT).toBeGreaterThanOrEqual(40)
    expect(TIER3_EXTENDED_PATTERN_COUNT).toBeLessThanOrEqual(60)
  })

  // A11 TIER 词库扩展: 每 tier 新增 ≤8 词, 各自触发对应 tier 命中且 penalty 方向正确 (密度制)
  it("A11: new TIER1 strong-signal words hit tier1 + raise penalty (density)", () => {
    const newTier1 = [
      "意味深长", "久久无法平静", "涌上心头", "难以忘怀",
      "刻骨铭心", "历历在目", "心潮澎湃", "思绪万千",
    ]
    const report = slopScore(newTier1.join("。") + "。")
    const kws = report.tier1Hits.map((h) => h.kw)
    for (const w of newTier1) expect(kws).toContain(w)
    // 密度制: 这些强信号词单独出现即推高 penalty, 且不误入 tier2/3 主导
    expect(report.slopPenalty).toBeGreaterThan(0)
    expect(report.slopPenalty).toBeLessThanOrEqual(10)
  })

  it("A11: new TIER2 suspicious modifiers hit tier + raise penalty (density)", () => {
    const newTier2 = [
      "微微一愣", "一丝不易察觉的", "莫名地", "若有所思地",
      "说不清缘由", "无端地", "隐约觉得", "怔怔地",
    ]
    const report = slopScore(newTier2.join("。") + "。")
    const kws = report.tier2Hits.map((h) => h.kw)
    for (const w of newTier2) expect(kws).toContain(w)
    expect(report.slopPenalty).toBeGreaterThan(0)
    expect(report.slopPenalty).toBeLessThanOrEqual(10)
  })

  it("A11: new TIER3 mechanical-filler patterns hit + raise penalty (density)", () => {
    const content = "喃喃自语了几句。眼底深处闪过一抹光。压在心头的秘密。出来时已成定局。暗中计划着。不禁陷入深思。内心深处涌起的情绪。刚想开口又止住。"
    const report = slopScore(content)
    const kws = report.tier3Hits.map((h) => h.kw)
    for (const re of ["喃喃自语", "眼底深处闪过", "压在心头的", "出来时已成", "暗中计划", "不禁陷入", "内心深处涌起的", "刚想开口"]) {
      expect(kws.some((k) => k.includes(re))).toBe(true)
    }
    expect(report.slopPenalty).toBeGreaterThan(0)
    expect(report.slopPenalty).toBeLessThanOrEqual(10)
  })

  it("#123.1/#123.2/#123.3: NFKC comma boundary, ellipsisCount=1, curly quotes, 额 word boundary, and xianxia dunhao relaxation", () => {
    // 跨全角逗号不误命中 既...又...
    const commaReport = slopScore("他既开心，又难过。他停顿了一下……没再开口。")
    expect(commaReport.tier3Hits.some((h) => h.kw.includes("既"))).toBe(false)
    // 单个中文省略号 …… 计为 1 次而非 NFKC 后的 2 次
    expect(commaReport.ellipsisCount).toBe(1)

    // 弯引号 “” 对白命中 TIER3_FILLER，直角引号 「」 命中 detectChorusSing
    const curlyReport = slopScore("“好久不见”他低声说。")
    expect(curlyReport.tier3Hits.some((h) => h.kw.includes("好久不见"))).toBe(true)
    const cornerChorus = detectChorusSing("「杀！」\n「冲！」\n「上！」")
    expect(cornerChorus).toHaveLength(1)

    // overCorrectionReport 不把 额角/金额/额外/定额/全额 误计为假口语叹词
    const eFalsePositive = overCorrectionReport("他抹去额角冷汗，清点金额，发现还有额外定额与全额赔付。")
    expect(eFalsePositive.fillerCount).toBe(0)
    const eTruePositive = overCorrectionReport("“额，这个……额，我也说不好。”")
    expect(eTruePositive.fillerCount).toBe(2)

    // 古风/仙侠放宽顿号三连
    const xianxiaText = "储物袋里装着灵石、丹药、符箓，整整齐齐。"
    expect(cavityPatternPenalty(xianxiaText, { genre: "仙侠" }).hits).toHaveLength(0)
    expect(cavityPatternPenalty(xianxiaText).hits.length).toBeGreaterThan(0)
  })
})

describe("S1a 防绕过预处理 normalizeText + TIER 词库补全 (roadmap S1 P1 机械层)", () => {
  it("normalizeText strips zero-width chars (ZWSP/ZWNJ/ZWJ/word-joiner/BOM)", () => {
    const zwsps = "\u200B\u200C\u200D\u2060\uFEFF"
    const result = normalizeText(`总而言之${zwsps}事情就这样${zwsps}结束了`)
    expect(result.zeroWidthCount).toBe(10)
    expect(result.text).toContain("总而言之")
    expect(result.text).not.toContain("\u200B")
  })

  it("slopScore detects TIER1 banned word hidden with ZWSP bypass (zero-width no longer bypasses lexicon)", () => {
    // humanizer 注入零宽使 "总而言之" 精确匹配失效
    const bypassText = "总\u200B而言之，这个项目势在必行。"
    const report = slopScore(bypassText)
    expect(report.tier1Hits.some((h) => h.kw === "总而言之")).toBe(true)
    expect(report.bypassCount).toBeGreaterThan(0)
    expect(report.slopPenalty).toBeGreaterThan(0)
  })

  it("slopScore normalizes CJK homoglyphs before matching (C2 口径: 常见繁简互转只还原不计 bypass)", () => {
    // 同形字: 彷彿 (異體) vs 仿佛 (词库)。C2 重定义后 彷彿 属常见繁简/異嵂互换字,
    // 文本仍被还原 (词库命中), 但不计入 homoglyphCount/bypassCount (不把合法繁体当 AI 旁路)。
    const homoglyphText = "他彷彿回到了从前。"
    const report = slopScore(homoglyphText)
    expect(report.tier1Hits.some((h) => h.kw === "仿佛")).toBe(true)
    expect(report.homoglyphCount).toBe(0)
    expect(report.bypassCount).toBe(0)
  })

  it("C2: 纯繁体段落 bypassCount=0 且归一后词库检测仍命中 (不误判合法繁体文本)", () => {
    const trad = "顯然他們說這段時間，彷彿早就注定了一切。"
    const report = slopScore(trad)
    // 繁体常用字 (們/說/時間/…/彷彿) 只还原不计 bypass: 无零宽 + 无非疑同形。
    expect(report.zeroWidthCount).toBe(0)
    expect(report.homoglyphCount).toBe(0)
    expect(report.bypassCount).toBe(0)
    // 文本还原仍生效: 归一后词库命中仿佛 (TIER1)。
    expect(report.tier1Hits.some((h) => h.kw === "仿佛")).toBe(true)
  })

  it("C2: 西里尔同形字 (真正的 AI-humanizer 混淆) 计入 homoglyphCount/bypassCount", () => {
    // 西里尔 е U+0435 替换拉丁 e。“dанные” / cold 混淆: 人类正常写作不会出现。
    const cyr = "把值写进 c\u0435ll 数组" // c[е]ll
    const result = normalizeText(cyr)
    expect(result.text).toContain("cell")
    expect(result.homoglyphCount).toBe(1)
    expect(result.bypassCount).toBe(1)
    // slopScore 入口 (NFKC + normalizeText) 同样把西里尔同形计为 bypass。
    const report = slopScore(cyr)
    expect(report.homoglyphCount).toBeGreaterThan(0)
    expect(report.bypassCount).toBeGreaterThan(0)
  })

  it("C2: SUSPICIOUS_HOMOGLYPH_KEYS 只含生僻混淆字 (西里尔同形), 不含常见繁简互转字", () => {
    expect(SUSPICIOUS_HOMOGLYPH_KEYS.size).toBeGreaterThan(0)
    for (const s of ["裡", "說", "時間", "們", "話", "彷彿"]) {
      expect(SUSPICIOUS_HOMOGLYPH_KEYS.has(s)).toBe(false)
    }
  })

  it("S1a: humanizer-zh 23 条禁止模式词库补全 (新增 TIER1 词命中)", () => {
    const content = "众所周知，这个方案令人印象深刻且至关重要。其影响显而易见，不可否认的是，它从多维度彰显了价值，效果淋漓尽致。"
    const report = slopScore(content)
    const kws = report.tier1Hits.map((h) => h.kw)
    for (const w of ["众所周知", "令人印象深刻", "至关重要", "显而易见", "不可否认", "多维度", "彰显", "淋漓尽致"]) {
      expect(kws).toContain(w)
    }
    expect(report.slopPenalty).toBeGreaterThanOrEqual(8)
    expect(report.slopPenalty).toBeLessThanOrEqual(10)
  })

  it("normalizeText is idempotent and preserves clean prose", () => {
    const clean = "雨停后，阿青把潮湿的绳子挂在门槛上。"
    const once = normalizeText(clean)
    const twice = normalizeText(once.text)
    expect(once.text).toBe(clean)
    expect(twice.text).toBe(once.text)
    expect(once.bypassCount).toBe(0)
  })
})

describe("P0 角色-动作关联检测 detectCharacterActions + characterActionsToText", () => {
  it("detects actions and attributes them to the nearest character from caller-supplied characterNames", () => {
    // R2-W08：归因依赖调用方传入的当前书目角色名单，不再硬编码任何特定作品人名
    const gap = "。".repeat(100)
    const cast = ["林墨", "顾青", "沈鸢"]
    const hits = detectCharacterActions(`林墨推了推眼镜${gap}顾青后退了一步${gap}沈鸢抠指甲`, cast)
    const byAction = new Map(hits.map((h) => [h.action, h]))
    expect(byAction.get("推眼镜")!.perCharacter["林墨"]).toBeGreaterThanOrEqual(1)
    expect(byAction.get("后退")!.perCharacter["顾青"]).toBeGreaterThanOrEqual(1)
    expect(byAction.get("抠指甲")!.perCharacter["沈鸢"]).toBeGreaterThanOrEqual(1)
  })

  it("counts repeated actions per character and falls back to 未知 when characterNames omitted or no match nearby", () => {
    const repeated = detectCharacterActions("林墨推了推眼镜，林墨又推了推眼镜，林墨再推了推眼镜。", ["林墨"])
    const push = repeated.find((h) => h.action === "推眼镜")!
    expect(push.totalCount).toBe(3)
    expect(push.perCharacter["林墨"]).toBe(3)

    // 未传 characterNames 时不再硬编码匹配《8人》人名，一律归因至 未知
    const withoutCast = detectCharacterActions("白砚推了推眼镜，王迦后退了一步，苏未晞抠指甲。")
    expect(withoutCast.find((h) => h.action === "推眼镜")!.perCharacter["未知"]).toBe(1)
    expect(withoutCast.find((h) => h.action === "后退")!.perCharacter["未知"]).toBe(1)
    expect(withoutCast.find((h) => h.action === "抠指甲")!.perCharacter["未知"]).toBe(1)
  })

  it("keeps the closer character when multiple names share one attribution window", () => {
    // 窗口内同时出现沈鸢(远)与林墨(近): 林墨更近应胜出
    const hits = detectCharacterActions(`沈鸢${("。").repeat(70)}林墨推了推眼镜。`, ["沈鸢", "林墨"])
    const push = hits.find((h) => h.action === "推眼镜")!
    expect(push.perCharacter["林墨"]).toBe(1)
    expect(push.perCharacter["沈鸢"]).toBeUndefined()
  })

  it("renders empty text for empty hits and skips single-occurrence hits", () => {
    expect(characterActionsToText([])).toBe("")
    const single: CharacterActionHit[] = [
      { action: "推眼镜", type: "mannerism", totalCount: 1, suggest: "s", perCharacter: { 白砚: 1 } },
    ]
    expect(characterActionsToText(single)).toBe("角色行为模式检测:")
  })

  it("renders warn/notice lines and per-character breakdown sorted by count", () => {
    const hits: CharacterActionHit[] = [
      {
        action: "推眼镜",
        type: "mannerism",
        totalCount: 3,
        suggest: "建议 ≤3 次/角色",
        perCharacter: { 白砚: 2, 王迦: 1 },
      },
      {
        action: "低下头",
        type: "reaction",
        totalCount: 2,
        suggest: "建议 ≤3 次",
        perCharacter: { 白砚: 2 },
      },
    ]
    const text = characterActionsToText(hits)
    expect(text).toContain("⚠️")
    expect(text).toContain("ℹ️")
    expect(text).toContain("推眼镜")
    expect(text).toContain("白砚: 2 次")
    expect(text).not.toContain("王迦: 1 次") // per-char count < 2 skipped
  })
})

describe("slopReportToText 附加分支 (bypass / 单 tier / 密度行)", () => {
  it("renders bypass 痕迹 line when zero-width chars were stripped", () => {
    const report = slopScore("显\u200B然，目光交汇的瞬间。")
    expect(report.bypassCount).toBeGreaterThan(0)
    const text = slopReportToText(report)
    expect(text).toContain("防绕过痕迹")
  })

  it("renders tier2-only hits without tier1/tier3 lines", () => {
    const report = slopScore("与此同时，这很复杂。他推开门走了出去。夜色很深。")
    expect(report.tier2Hits.length).toBeGreaterThan(0)
    const text = slopReportToText(report)
    expect(text).toContain("可疑词")
    expect(text).not.toContain("强禁用词")
    expect(text).not.toContain("机械句式")
  })

  it("renders transition-opener ratio line when >40% of paragraphs start with 转折词", () => {
    const report = slopScore("然而他来了。\n但是他又走了。\n然而他又来了。\n但是他又走了。")
    expect(report.transitionOpenerRatio).toBeGreaterThan(0.4)
    const text = slopReportToText(report)
    expect(text).toContain("段落转折词开头过多")
  })

  it("omits CV line when sentence lengths are varied (CV >= 0.1)", () => {
    const report = slopScore("显然。事实。这一切都结束了。他推开门走了出去。夜色很深。")
    expect(report.sentenceLengthCV).toBeGreaterThanOrEqual(0.1)
    const text = slopReportToText(report)
    expect(text).not.toContain("句长过于一致")
  })
})

// ============================================================================
// P0-1: Humanizer Cavity Guard + P1-5 规则补漏 (2026 检测对抗前沿)
// ============================================================================
describe("P0-1 overCorrectionReport — 反改写器腔 (humanizer 腔)", () => {
  it("句长过度齐整 → 改写痕迹", () => {
    const r = overCorrectionReport("他走了。她来了。天黑了。风起了。灯灭了。门关了。")
    expect(r.sentenceLengthCV).toBeLessThan(0.08)
    expect(r.flags.some((f) => f.includes("齐整"))).toBe(true)
    expect(r.humanizerCavityScore).toBeGreaterThan(0)
  })

  it("假口语密度异常 → 改写痕迹", () => {
    const fillerText = Array.from({ length: 12 }, () => "呃，这个嘛，嗯那个……").join("")
    const r = overCorrectionReport(fillerText)
    expect(r.fillerDensityPer1000).toBeGreaterThan(3)
    expect(r.flags.some((f) => f.includes("填充词"))).toBe(true)
  })

  it("正常文本 → 无标记", () => {
    const r = overCorrectionReport("他推开门，夜风卷着雨丝扑在脸上。走廊尽头那盏灯还亮着，像一只不肯闭上的眼睛。")
    expect(r.flags).toEqual([])
    expect(r.humanizerCavityScore).toBe(0)
  })

  it("overCorrectionToText 空 flags 返回空串", () => {
    expect(overCorrectionToText({ sentenceLengthCV: 0.5, fillerDensityPer1000: 1, fillerCount: 2, humanizerCavityScore: 0, flags: [] })).toBe("")
  })

  it("overCorrectionToText 有 flags 时输出报告", () => {
    const text = overCorrectionToText({ sentenceLengthCV: 0.05, fillerDensityPer1000: 5, fillerCount: 10, humanizerCavityScore: 0.8, flags: ["句长过度齐整 (CV 0.05) — 机械模板嫌疑", "假口语填充词密度异常 (5.0/千字) — humanizer 腔嫌疑"] })
    expect(text).toContain("综合改写痕迹分 0.80")
  })
})

describe("P1-5 cavityPatternPenalty — 2026 强信号补漏", () => {
  it("夸大腔命中有惩罚", () => {
    const { penalty, hits } = cavityPatternPenalty("这是划时代的革命性突破，史无前例的开创性时刻。")
    expect(hits.length).toBeGreaterThan(0)
    expect(penalty).toBeGreaterThan(0)
  })

  it("格言腔命中", () => {
    const { hits } = cavityPatternPenalty("所谓命运，不过是人自己选择的结果。")
    expect(hits.length).toBeGreaterThan(0)
  })

  it("三连排比命中", () => {
    const { hits } = cavityPatternPenalty("他愤怒、绝望、崩溃，最终沉默。")
    expect(hits.length).toBeGreaterThan(0)
  })

  it("稻草人腔命中", () => {
    const { hits } = cavityPatternPenalty("有人说，坚持就是胜利。")
    expect(hits.length).toBeGreaterThan(0)
  })

  it("干净文本零惩罚", () => {
    const { penalty, hits } = cavityPatternPenalty("他推开门走了出去，夜色很深，远处有狗叫。")
    expect(hits).toEqual([])
    expect(penalty).toBe(0)
  })
})

describe("§GAP-90-04 rollupStyleStats 全书级文体统计 (ainovel style_stats 模式)", () => {
  const cleanChapter = "他推开门走了出去，夜色很深，远处有狗叫。灯还亮着，风把落叶卷进院子。"

  it("章数不足返回 null（非失败，调用方跳过注入）", () => {
    expect(rollupStyleStats([])).toBeNull()
    expect(rollupStyleStats([cleanChapter, cleanChapter])).toBeNull()
    expect(rollupStyleStats(Array.from({ length: STYLE_STATS_MIN_CHAPTERS - 1 }, () => cleanChapter))).toBeNull()
  })

  it("5 章干净文本 rollup：chapters=5，degraded=false，短结尾占比 1", () => {
    // 5 章正文各不相同：同一长句不跨 ≥3 章出现 → repeatedSentences 为空。
    // （若 5 章用完全相同正文，跨章重复句检出正是正确行为，见下一用例。）
    const variants = [
      "他推开门走了出去，夜色很深，远处有狗叫。灯还亮着，风把落叶卷进院子。",
      "她合上书站起身来，窗外雨声渐密，檐下水珠连成了线。",
      "老周点燃旱烟，火光照亮他布满皱纹的脸，沉默在屋里蔓延开来。",
      "马蹄声由远及近，尘土飞扬中一骑黑马冲进了镇口。",
      "他把信折好塞进怀里，转身消失在人群之中，再也没有回头。",
    ]
    const stats = rollupStyleStats(variants)
    expect(stats).not.toBeNull()
    expect(stats!.chapters).toBe(5)
    expect(stats!.avgPenalty).toBe(0)
    expect(stats!.maxPenalty).toBe(0)
    expect(stats!.degraded).toBe(false)
    expect(stats!.topPatterns).toEqual([])
    expect(stats!.repeatedSentences).toEqual([])
    expect(stats!.shortEndingRatio).toBe(0.8) // 5 变体中 1 章末行 31 字超 30 字阈值
  })

  it("跨 ≥3 章逐字重复长句被检出（复读交代证据）", () => {
    const repeat = "夜色很深远处传来了几声断断续续的狗叫"
    const chapters = Array.from({ length: 5 }, (_, i) =>
      i < 3 ? `${cleanChapter}${repeat}。` : cleanChapter,
    )
    const stats = rollupStyleStats(chapters)
    expect(stats).not.toBeNull()
    expect(stats!.repeatedSentences.length).toBeGreaterThan(0)
    // 目标复读句必须在检出集合中（排序按 count 降序，[0] 可能是更高频的底句，不强求位置）
    const hit = stats!.repeatedSentences.find((s) => s.text.includes(repeat))
    expect(hit).toBeDefined()
    expect(hit!.chapters).toBeGreaterThanOrEqual(3)
  })

  it("bookStyleStatsToText：null 返回空串，正常统计可文本化", () => {
    expect(bookStyleStatsToText(null)).toBe("")
    const stats = rollupStyleStats(Array.from({ length: 5 }, () => cleanChapter))
    const text = bookStyleStatsToText(stats)
    expect(text).toContain("全书文体统计")
    expect(text).toContain("5 章")
    expect(text).toContain("章末短结尾占比")
  })
})

describe("R24结构层三件套（RCP-20261014-1311）", () => {
  it("detectChorusSing：连续3段喊话命中", () => {
    const t = "叙述段。\n\n“冲！”\n\n“顶住！”\n\n“跟上！”\n\n收尾叙述。"
    const hits = detectChorusSing(t)
    expect(hits.length).toBe(1)
    expect(hits[0]?.shouts).toBe(3)
  })
  it("detectChorusSing：2段喊话不命中、空文本返回[]", () => {
    expect(detectChorusSing("“冲！”\n\n“顶住！”")).toEqual([])
    expect(detectChorusSing("")).toEqual([])
  })
  it("countEchoFamily：家族≥3次上报", () => {
    const t = "一个都不许掉。一个都不许散。一个都不许退。各自为战。"
    expect(countEchoFamily(t, ["一个都不"])).toEqual([{ family: "一个都不", count: 3 }])
    expect(countEchoFamily(t, ["子时见"])).toEqual([])
  })
  it("detectSilentStretch：名字连续缺席8段命中", () => {
    const paras = ["沈鸢在。", ...Array.from({ length: 9 }, (_, i) => `风声第${i}段。`), "沈鸢回来了。"]
    const hits = detectSilentStretch(paras.join("\n\n"), ["沈鸢"])
    expect(hits.length).toBe(1)
    expect(hits[0]?.fromPara).toBe(2)
    expect(hits[0]?.toPara).toBe(10)
    expect(hits[0]?.ratio ?? 0).toBeGreaterThan(0.5)
  })
  it("detectSilentStretch：空文本/空名单返回[]", () => {
    expect(detectSilentStretch("", ["沈鸢"])).toEqual([])
    expect(detectSilentStretch("沈鸢在。", [])).toEqual([])
  })
})

describe("机械 slop 覆盖补齐（残留行）", () => {
  it("overCorrectionReport：句长极不规则触发改写器腔 flag", () => {
    const r = overCorrectionReport(
      "好。来。去。看。他沿着那条蜿蜒曲折的山路一直往上走穿过茂密的树林越过湍急的溪流终于在天亮之前看到了远处村庄里星星点点的灯火。",
    )
    expect(r.flags.some((f) => f.includes("不规则"))).toBe(true)
    expect(r.humanizerCavityScore).toBeGreaterThan(0)
  })

  it("detectChorusSing：无闭合引号的段落不算喊话", () => {
    expect(detectChorusSing("“没有结尾的喊话\n\n普通段落。")).toEqual([])
    expect(detectChorusSing("“这是一段超过二十四个字的很长很长的喊话内容啊”\n\n普通段落。")).toEqual([])
  })

  it("rollupStyleStats：术语命中聚合/排序截断/包含去重全覆盖", () => {
    const chapters = [
      "这一切显然发生了，事实上他说白了就是众所周知的事情。",
      "与此同时他紧接着赶到显然有问题，就在这时赋能抓手底层逻辑出现了。",
      "在某种程度上这很复杂，然而他但是觉得莫名地若有所思地离开。",
      "多维度深层次彰显淋漓尽致，令人印象深刻至关重要。",
      "他推开门走了出去，夜色很深。",
    ]
    const stats = rollupStyleStats(chapters)
    expect(stats).not.toBeNull()
    // 命中词远超上限 → 截断到 8（break 分支）
    expect(stats!.topPatterns).toHaveLength(8)
    // 同词跨章累计（?? 存量分支）
    const xianran = stats!.topPatterns.find((p) => p.kw === "显然")
    expect(xianran?.total).toBe(2)
    // 被包含词去重（continue 分支）：“某种程度”被“在某种程度上”包含
    expect(stats!.topPatterns.some((p) => p.kw === "某种程度")).toBe(false)
    expect(stats!.degraded).toBe(true)
    const text = bookStyleStatsToText(stats)
    expect(text).toContain("全书高频短语")
    expect(text).toContain("文体退化")
  })

  it("bookStyleStatsToText：手工统计覆盖高频短语与跨章重复句文本化", () => {
    const text = bookStyleStatsToText({
      chapters: 5,
      avgPenalty: 8,
      maxPenalty: 9,
      degraded: true,
      topPatterns: [{ kw: "显然", total: 4, perChapter: 0.8 }],
      repeatedSentences: [{ text: "夜色很深远处传来了狗叫声", chapters: 3, count: 3 }],
      shortEndingRatio: 0.2,
    })
    expect(text).toContain("显然×4（章均0.8）")
    expect(text).toContain("跨章重复句（3 章×3 次）")
    expect(text).toContain("章末短结尾占比 20%")
  })
})

describe("机械 slop 覆盖补齐（静默短缺席不命中）", () => {
  it("detectSilentStretch：缺席段不足 8 段 → 空", () => {
    const t = ["沈鸢在。", "风声。", "雨声。", "沈鸢回来了。"].join("\n\n")
    expect(detectSilentStretch(t, ["沈鸢"])).toEqual([])
  })
})

describe("机械 slop 覆盖补齐第二轮（311/451/474）", () => {
  it("overCorrectionReport：纯假口语填充、无句长 flag 时只加 0.3", () => {
    const text = [
      "呃，他推开门走了出去。",
      "夜色很深，嗯，远处传来了几声断断续续的狗叫。",
      "灯还亮着，风把那个落叶卷进院子。",
      "她合上书站起身来，唔，窗外雨声渐密，檐下水珠连成了线。",
      "老周点烟。",
      "马蹄声由远及近，额，尘土飞扬中一骑黑马冲进了镇口。",
    ].join("")
    const r = overCorrectionReport(text)
    expect(r.flags).toHaveLength(1)
    expect(r.flags[0]).toContain("填充词")
    expect(r.humanizerCavityScore).toBeCloseTo(0.3)
  })

  it("rollupStyleStats：包含去重在截断前命中 continue", () => {
    const chapters = [
      "在某种程度上很复杂。",
      "某种程度的问题。",
      "她合上书站起身来，窗外雨声渐密，檐下水珠连成了线。",
      "老周点燃旱烟，火光照亮他布满皱纹的脸，沉默在屋里蔓延开来。",
      "马蹄声由远及近，尘土飞扬中一骑黑马冲进了镇口。",
    ]
    const stats = rollupStyleStats(chapters)
    expect(stats).not.toBeNull()
    const kws = stats!.topPatterns.map((p) => p.kw)
    // “某种程度”计数居首先入表，“在某种程度上”被包含去重
    expect(kws).toContain("某种程度")
    expect(kws).not.toContain("在某种程度上")
  })

  it("rollupStyleStats：空章节不计章末短结尾", () => {
    const stats = rollupStyleStats([
      "",
      "她合上书站起身来，窗外雨声渐密，檐下水珠连成了线。",
      "老周点燃旱烟，火光照亮他布满皱纹的脸，沉默在屋里蔓延开来。",
      "马蹄声由远及近，尘土飞扬中一骑黑马冲进了镇口。",
      "他把信折好塞进怀里，转身消失在人群之中，再也没有回头。",
    ])
    expect(stats).not.toBeNull()
    expect(stats!.chapters).toBe(5)
    expect(stats!.shortEndingRatio).toBe(0.8)
  })
})

describe("MOD-16 1A/1B 分层审计、专名不变性与 H11/X20 检测器", () => {
  it("auditTier1A1BSubscores 独立拆分 1A 指纹词与 1B 啰嗦清晰度子分及权重", () => {
    const sample = "显然这一切早有预兆，总而言之，他缓缓地、轻轻地、微微地非常缓慢地推开了门。"
    const audit = auditTier1A1BSubscores(sample)
    expect(audit.tier1a.weight).toBe(TIER_1A_AUDIT_WEIGHT)
    expect(audit.tier1b.weight).toBe(TIER_1B_AUDIT_WEIGHT)
    expect(audit.tier1a.hitCount).toBeGreaterThanOrEqual(2)
    expect(audit.tier1b.hitCount).toBeGreaterThanOrEqual(3)
    expect(audit.tier1a.subscore).toBeGreaterThan(0)
    expect(audit.tier1b.subscore).toBeGreaterThan(0)
    expect(audit.combinedWeightedScore).toBeGreaterThan(0)
  })

  it("verifyProperNounInvariance 校验修文前后专名丢失、篡改与凭空新增", () => {
    const before = "林渊带着青铜钥匙走进黑石镇。"
    const preserved = "林渊攥紧青铜钥匙，大步迈入黑石镇。"
    expect(verifyProperNounInvariance(before, preserved, ["林渊", "青铜钥匙", "黑石镇"]).invariant).toBe(true)

    const mutated = "林远攥紧钥匙走进黑石镇，身后跟着沈鸢。"
    const check = verifyProperNounInvariance(before, mutated, ["林渊", "青铜钥匙", "黑石镇", "沈鸢"])
    expect(check.invariant).toBe(false)
    expect(check.dropped).toEqual(expect.arrayContaining(["林渊", "青铜钥匙"]))
    expect(check.altered).toContain("林渊")
    expect(check.addedUnknown).toContain("沈鸢")
  })

  it("H11 detectRepeatedParagraphOpenings 与 X20 detectRepetitionAtDistance 精准命中与零误报", () => {
    const clean = "雨砸在瓦檐上。\n\n陈默拎起灯笼推门。\n\n院角老槐树沙沙作响。"
    expect(detectRepeatedParagraphOpenings(clean)).toEqual([])
    expect(detectRepetitionAtDistance(clean)).toEqual([])

    const repeatedOpenings = "林渊走过走廊。\n\n林渊走进密室。\n\n林渊走近石台。"
    const h11 = detectRepeatedParagraphOpenings(repeatedOpenings)
    expect(h11).toHaveLength(1)
    expect(h11[0]?.paragraphs).toEqual([1, 2, 3])

    const distant = [
      "灯芯骤然一矮，屋里暗了下来。",
      "桌边茶水早已凉透。",
      "门外风声停了。",
      "灯芯骤然一矮，他伸手摸向腰间刀柄。",
    ].join("\n\n")
    const x20 = detectRepetitionAtDistance(distant)
    expect(x20.length).toBeGreaterThanOrEqual(1)
    expect(x20[0]?.phrase).toBe("灯芯骤然一矮")
    expect(x20[0]?.maxParaGap).toBeGreaterThanOrEqual(2)

    // 覆盖早退、相邻不命中、子串去重与多命中排序
    expect(detectRepeatedParagraphOpenings("仅有一段")).toEqual([])
    expect(detectRepetitionAtDistance("一段。\n两段。")).toEqual([])
    const multiOpen = [
      "甲乙丙丁走过走廊。",
      "甲乙丙丁走进密室。",
      "甲乙丙丁走近石台。",
      "短",
      "子丑寅卯拉开木门。",
      "子丑寅卯推开石窗。",
      "子丑寅卯踏出院墙。",
    ].join("\n\n")
    const multiOpenHits = detectRepeatedParagraphOpenings(multiOpen, { prefixChars: 2, minRepeats: 3 })
    expect(multiOpenHits).toHaveLength(2)

    const multiDist = [
      "冷雨敲打青铜古殿门扉，青铜古殿门扉，冷风卷起落叶，黑雾笼罩荒野。",
      "冷风卷起落叶，桌灯微亮。",
      "走廊尽头空无一人，黑雾笼罩荒野。",
      "青铜古殿门扉微微震颤，风声骤停。",
      "冷雨敲打青铜古殿门扉，黑影掠过墙头。",
      "他收刀入鞘，转身离开，黑雾笼罩荒野。",
      "风声骤停，远山泛起鱼肚白。",
      "冷雨敲打青铜古殿门扉，钟声回荡山谷。",
    ].join("\n\n")
    const multiDistHits = detectRepetitionAtDistance(multiDist, { minParaGap: 2, minPhraseLen: 4, minCount: 2 })
    expect(multiDistHits.some((h) => h.phrase === "冷雨敲打青铜古殿门扉")).toBe(true)
    expect(multiDistHits.some((h) => h.phrase === "黑雾笼罩荒野")).toBe(true)
    expect(multiDistHits.some((h) => h.phrase === "青铜古殿门扉")).toBe(false)
    expect(multiDistHits.some((h) => h.phrase === "冷风卷起落叶")).toBe(false)
  })
})

describe("#206.5 GenreProfile.deAiExemptions — TIER1→TIER2 降档、每千字密度上限与 P1 不可关闭", () => {
  const neutralPad = [
    "秋雨敲在青石台阶上，檐角的水珠落进陶缸里发出闷响。",
    "老人把煤油灯芯拨亮半分，窗纸映出院外老槐树的枝影。",
    "灶膛里的柴火噼啪作响，铁壶嘴冒出细白的热气。",
    "远村的犬吠断断续续传来，又很快被夜风吞没。",
  ].join("")

  it("缺省与商业男频调用 coreSlopScore 逐字节一致（零行为变更）", () => {
    const sample = "他仿佛看见旧年的雪，宛如当年门前那场大雾。" + neutralPad.repeat(12)
    const defaultReport = coreSlopScore(sample)
    const xuanhuanReport = coreSlopScore(sample, { genre: "xuanhuan" })
    const maleReport = coreSlopScore(sample, { genre: "商业男频" })

    expect(JSON.stringify(xuanhuanReport)).toBe(JSON.stringify(defaultReport))
    expect(JSON.stringify(maleReport)).toBe(JSON.stringify(defaultReport))
    expect(defaultReport.downgradedTier1Hits).toBeUndefined()
    expect(defaultReport.tier1Hits.map((h) => h.kw)).toEqual(expect.arrayContaining(["仿佛", "宛如"]))
  })

  it("严肃文学 / 古风将指定修辞词从 TIER1 降档为 TIER2，在每千字密度上限内不误罚", () => {
    // 约 1000 字文本中仅出现 2 次降档修辞词（密度 ~2.0/千字 <= 3.0/千字）
    const literaryProse =
      "冬夜的长河仿佛凝成了铅块。" + neutralPad.repeat(6) +
      "灯影在水面宛如碎银。" + neutralPad.repeat(6)

    const defaultReport = coreSlopScore(literaryProse)
    const literaryReport = coreSlopScore(literaryProse, { genre: "严肃文学" })
    const ancientReport = coreSlopScore(literaryProse, { genre: "古风" })

    // 默认路径仍记为 TIER1 并产生罚分
    expect(defaultReport.tier1Hits.map((h) => h.kw)).toEqual(expect.arrayContaining(["仿佛", "宛如"]))
    expect(defaultReport.slopPenalty).toBeGreaterThan(0)

    // 严肃文学 & 古风：降档到 TIER2，不再出现在 tier1Hits，且未超密度上限
    for (const report of [literaryReport, ancientReport]) {
      expect(report.tier1Hits).toHaveLength(0)
      expect(report.tier2Hits.map((h) => h.kw)).toEqual(expect.arrayContaining(["仿佛", "宛如"]))
      expect(report.downgradedTier1Hits?.map((h) => h.kw)).toEqual(expect.arrayContaining(["仿佛", "宛如"]))
      expect(report.downgradedDensityExceeded).toBe(false)
      expect(report.slopPenalty).toBeLessThan(defaultReport.slopPenalty)
    }
  })

  it("严肃文学超每千字密度上限时触发超限加罚（绝非放任滥用）", () => {
    // 约 1000 字文本中高频堆砌 5 次修辞词（密度 ~5.0/千字 > 3.0/千字）
    const overusedProse = [
      "雪仿佛下了一整夜。",
      neutralPad.repeat(2),
      "山脊宛如沉默的巨兽。",
      neutralPad.repeat(2),
      "雾气犹如棉絮铺满河谷。",
      neutralPad.repeat(2),
      "钟声如同远方传来的叹息。",
      neutralPad.repeat(2),
      "时间似乎停在了门槛外。",
      neutralPad.repeat(2),
    ].join("")

    const cappedReport = coreSlopScore(overusedProse, { genre: "literary" })
    const looseCapReport = coreSlopScore(overusedProse, {
      deAiExemptions: { downgradeTier1ToTier2: ["似乎", "仿佛", "如同", "宛如", "犹如"], maxDensityPerK: 10 },
    })

    expect(cappedReport.tier1Hits).toHaveLength(0)
    expect(cappedReport.downgradedDensityExceeded).toBe(true)
    expect(cappedReport.slopPenalty).toBeGreaterThan(looseCapReport.slopPenalty)
    expect(cappedReport.slopPenalty).toBeGreaterThanOrEqual(5)
  })

  it("P1 门不可关闭：严肃文学模式下总结腔/解释腔硬 AI 词仍命中 TIER1 并触发 block", () => {
    const hardSlop =
      "综上所述，总而言之，毫无疑问这一切显而易见，不可否认其令人印象深刻且至关重要，显然事实上不言而喻。"
    const literaryHardReport = coreSlopScore(hardSlop, { genre: "literary" })
    expect(literaryHardReport.tier1Hits.map((h) => h.kw)).toEqual(
      expect.arrayContaining(["综上所述", "总而言之", "毫无疑问", "显而易见", "不可否认"]),
    )
    expect(classifySlop(literaryHardReport)).toBe("block")

    // 即使传入极端 maxDensityPerK: Infinity 也无法关停 P1 门
    const infinityAttempt = coreSlopScore(hardSlop, {
      deAiExemptions: { downgradeTier1ToTier2: ["仿佛"], maxDensityPerK: Number.POSITIVE_INFINITY },
    })
    expect(classifySlop(infinityAttempt)).toBe("block")
  })
})
