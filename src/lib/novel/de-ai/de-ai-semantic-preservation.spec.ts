// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { describe, expect, it } from "vitest"
import { checkSemanticPreservation } from "./de-ai-semantic-preservation"
import { lockProtectedSpans } from "./de-ai-preserve-lock"

describe("W0-5: de-ai semantic preservation guard & paired-stack long quote lock", () => {
  it("blocks negation polarity flips (p0_block) while exempting equivalent rewrites", () => {
    const flipped = checkSemanticPreservation(
      "林渊绝不会把密信交给陈烬。",
      "林渊最终会把密信交给陈烬。",
    )
    expect(flipped.passed).toBe(false)
    expect(flipped.hasP0Block).toBe(true)
    expect(flipped.violations.some((v) => v.kind === "negation_flipped" && v.severity === "p0_block")).toBe(true)

    // 豁免：「并非 A，而是 B」等价改写为「是 B，而非 A」
    const safeContrast = checkSemanticPreservation(
      "他并非怯战，而是另有谋划。",
      "他是另有谋划，而非怯战。",
    )
    expect(safeContrast.hasP0Block).toBe(false)

    // 豁免：双重否定「不得不」等价改写为「只能」
    const safeDoubleNeg = checkSemanticPreservation(
      "形势所迫，他不得不暂退三步。",
      "形势所迫，他只能暂退三步。",
    )
    expect(safeDoubleNeg.hasP0Block).toBe(false)
  })

  it("detects condition alterations and limit/unit changes", () => {
    const condRes = checkSemanticPreservation(
      "只要破了阵眼，门就会开。",
      "只有破了阵眼，门才会开。",
    )
    expect(condRes.violations.some((v) => v.kind === "condition_altered")).toBe(true)

    const limitRes = checkSemanticPreservation(
      "密室里至少藏着三名死士，必须三日内赶到。",
      "密室里至多藏着三名死士，必须三年内赶到。",
    )
    expect(limitRes.violations.some((v) => v.kind === "limit_or_unit_changed")).toBe(true)
  })

  it("blocks actor role swaps (p0_block) while allowing valid active/passive conversion", () => {
    const swapped = checkSemanticPreservation(
      "林渊挥剑刺伤了陈烬。",
      "陈烬挥剑刺伤了林渊。",
      { characterNames: ["林渊", "陈烬"] },
    )
    expect(swapped.hasP0Block).toBe(true)
    expect(swapped.violations.some((v) => v.kind === "actor_role_swapped" && v.severity === "p0_block")).toBe(true)

    // 主被动等价转换不应误报
    const passiveEquiv = checkSemanticPreservation(
      "林渊把陈烬推开了。",
      "陈烬被林渊推开了。",
      { characterNames: ["林渊", "陈烬"] },
    )
    expect(passiveEquiv.violations.some((v) => v.kind === "actor_role_swapped")).toBe(false)
  })

  it("detects cross-sentence figure swaps and dialogue attribution changes", () => {
    const numSwapped = checkSemanticPreservation(
      "东门守军有300人。西门守军有500人。",
      "东门守军有500人。西门守军有300人。",
    )
    expect(numSwapped.violations.some((v) => v.kind === "figures_swapped")).toBe(true)

    const attrChanged = checkSemanticPreservation(
      "林渊低声道：“今夜子时动手。”",
      "陈烬低声道：“今夜子时动手。”",
      { characterNames: ["林渊", "陈烬"] },
    )
    expect(attrChanged.hasP0Block).toBe(true)
    expect(attrChanged.violations.some((v) => v.kind === "attribution_changed" && v.severity === "p0_block")).toBe(true)
  })

  it("locks long dialogues (> 80 chars, up to 800 chars) and nested paired quotes cleanly", () => {
    const longDialogue = `“${"这段长对白记录了十年前宗门秘库失窃的全部经过与各方口供细节，".repeat(8)}你务必牢记。”`
    expect(longDialogue.length).toBeGreaterThan(200)
    expect(longDialogue.length).toBeLessThan(800)

    const nested = `林渊叹道：“师父临终前只留下『切勿轻信白衣人』这七个字，我一直记在心里。”`
    const text = `夜色渐沉。\n${longDialogue}\n${nested}`
    const lock = lockProtectedSpans(text)
    const quoteSpans = lock.spans.filter((s) => s.kind === "quote").map((s) => s.original)
    expect(quoteSpans).toContain(longDialogue)
    expect(quoteSpans).toContain("“师父临终前只留下『切勿轻信白衣人』这七个字，我一直记在心里。”")
    expect(lock.restore(lock.maskedText)).toBe(text)
    expect(lock.verify(lock.restore(lock.maskedText))).toEqual({ restored: true, missing: [] })
  })

  it("covers unequal sentence alignment, condition/unit/Chinese-numeral/passive-voice & edge cases", () => {
    // 相等文本早退 & 空文本
    expect(checkSemanticPreservation("原文不变。", "原文不变。").passed).toBe(true)
    expect(checkSemanticPreservation("", "新增一段。").passed).toBe(true)

    // 必要条件改充分条件 / 丢失除非否则 / 假设条件变无条件
    expect(
      checkSemanticPreservation("只有拿到玉佩，才能进入秘阁。", "只要拿到玉佩，就能进入秘阁。").violations.some(
        (v) => v.kind === "condition_altered",
      ),
    ).toBe(true)
    expect(
      checkSemanticPreservation("除非天亮，否则不可出门。", "天亮之后再出门。").violations.some(
        (v) => v.kind === "condition_altered",
      ),
    ).toBe(true)
    expect(
      checkSemanticPreservation("如果雨停了，我们就动身出发。", "雨停了，我们就动身出发。").violations.some(
        (v) => v.kind === "condition_altered",
      ),
    ).toBe(true)

    // 双重否定反向等价（「只能」->「不得不」）
    expect(
      checkSemanticPreservation("他只能退后三步。", "他不得不退后三步。").hasP0Block,
    ).toBe(false)

    // 中文数字跨句互换（含十/百/千/万）
    const cnNumSwap = checkSemanticPreservation(
      "北城屯粮两万石，守军十五营。南城屯粮三千石，守军八十营。",
      "北城屯粮三千石，守军八十营。南城屯粮两万石，守军十五营。",
    )
    expect(cnNumSwap.violations.some((v) => v.kind === "figures_swapped")).toBe(true)

    // 句数不等时的锚点对齐 + 小窗口配对 + 纯扩写不误杀
    const unequalFlipped = checkSemanticPreservation(
      "第一句保持不变。林渊没有打开青铜门。最后一句保持不变。",
      "第一句保持不变。林渊打开了青铜门。屋檐落雨。最后一句保持不变。",
    )
    expect(unequalFlipped.hasP0Block).toBe(true)

    const pureAppend = checkSemanticPreservation(
      "夜雨落下。",
      "夜雨落下。林渊没有说话。",
    )
    expect(pureAppend.passed).toBe(true)

    // 同量词仅改下界到精确界
    const exactBound = checkSemanticPreservation(
      "密室里仅剩三枚符箓。",
      "密室里超过三枚符箓。",
    )
    expect(exactBound.violations.some((v) => v.kind === "limit_or_unit_changed")).toBe(true)

    // 未关闭引号与单字不触发误锁
    const unclosed = lockProtectedSpans("林渊说道：“这句跨行\n另一行没有闭合引号")
    expect(unclosed.spans.filter((s) => s.kind === "quote")).toHaveLength(0)

    // 覆盖数字单位解析边界（standalone 十/零）、无方向动词角色句、无引号对话归属与大窗口跳过
    expect(
      checkSemanticPreservation(
        "前锋营有十人。后备营有二百人。",
        "前锋营有二百人。后备营有十人。",
      ).violations.some((v) => v.kind === "figures_swapped"),
    ).toBe(true)
    expect(
      checkSemanticPreservation("林渊和陈烬并肩而立。", "陈烬和林渊并肩而立。", {
        characterNames: ["林渊", "陈烬"],
      }).violations.some((v) => v.kind === "actor_role_swapped"),
    ).toBe(false)
    expect(
      checkSemanticPreservation("林渊说道今夜出发。", "陈烬说道今夜出发。", {
        characterNames: ["林渊", "陈烬"],
      }).violations.some((v) => v.kind === "attribution_changed"),
    ).toBe(false)
    expect(
      checkSemanticPreservation("林渊看着窗外：“夜色深了。”", "陈烬低声道：“夜色深了。”", {
        characterNames: ["林渊", "陈烬"],
      }).violations.some((v) => v.kind === "attribution_changed"),
    ).toBe(false)
    // 窗口大于 4 的增删段跳过配对不报错
    expect(
      checkSemanticPreservation(
        "首句相同。一。二。三。四。五。末句相同。",
        "首句相同。甲。乙。丙。丁。戊。己。末句相同。",
      ).passed,
    ).toBe(true)
    // 仅单个角色名或重叠名边界
    expect(
      checkSemanticPreservation("林渊把林渊云推开了。", "林渊云把林渊推开了。", {
        characterNames: ["林渊"],
      }).passed,
    ).toBe(true)

    // preserve-lock 额外边界：孤立闭合引号、单字引号、超 800 字引号、\r 重置栈
    const quoteEdge = lockProtectedSpans(
      `孤立闭合”与单字“啊”还有\r回车重开“正常对白”以及超长“${"甲".repeat(820)}”`,
    )
    const lockedQuotes = quoteEdge.spans.filter((s) => s.kind === "quote").map((s) => s.original)
    expect(lockedQuotes).toEqual(["“正常对白”"])
  })

  it("Issue #185.5 / #194.5b: 豁免常见含否定字固定词与 AI 套话成语，删除套话不误报 negation_flipped", () => {
    const aiFillerCases: Array<[string, string]> = [
      ["毫无疑问，这场决斗改变了宗门格局。", "这场决斗改变了宗门格局。"],
      ["毋庸置疑，他早已看穿了骗局。", "他早已看穿了骗局。"],
      ["不言而喻，那封密信藏着杀机。", "那封密信藏着杀机。"],
      ["不可否认，对手的剑法极为凌厉。", "对手的剑法极为凌厉。"],
      ["不难看出，院中石碑被人动过手脚。", "院中石碑被人动过手脚。"],
      ["不得不说，这笔买卖做得很划算。", "这笔买卖做得很划算。"],
      ["守卫无一例外都倒在廊下。", "守卫全都倒在廊下。"],
      ["眼前一幕简直不可思议。", "眼前一幕令人震惊。"],
    ]
    for (const [orig, rev] of aiFillerCases) {
      const res = checkSemanticPreservation(orig, rev)
      expect(res.hasP0Block, orig).toBe(false)
      expect(res.violations.some((v) => v.kind === "negation_flipped"), orig).toBe(false)
    }

    const safeCompoundCases: Array<[string, string]> = [
      ["江湖是非太多，他选择隐居。", "江湖纷争太多，他选择隐居。"],
      ["残船缓缓沉没在黑雾里。", "残船缓缓坠入黑雾里。"],
      ["此人剑术无双，神色不善。", "此人剑术绝顶，神色冷峻。"],
      ["他的未婚妻与未婚夫家早已退婚。", "那位旧日婚约对象早已退婚。"],
      ["洪水淹没古镇，旧族就此没落。", "洪水吞掉古镇，旧族就此衰败。"],
      ["天才终究被埋没，田产也被没收。", "天才终究受冷落，田产也被充公。"],
      ["他气度不凡，却觉得宴席无聊无比。", "他气度出众，却觉得宴席枯燥透顶。"],
    ]
    for (const [orig, rev] of safeCompoundCases) {
      const res = checkSemanticPreservation(orig, rev)
      expect(res.hasP0Block, orig).toBe(false)
      expect(res.violations.some((v) => v.kind === "negation_flipped"), orig).toBe(false)
    }
  })

  it("Issue #185.5 / #194.5b: 紧缩 SPEAKER_VERB_RE 裸“道”，排除知道/官道/道理/剑道等非对话复合词误判", () => {
    const nonDialogueDaoCases: Array<[string, string]> = [
      ["林渊知道这件事：“绝不能外泄。”", "陈烬知晓内情：“绝不能外泄。”"],
      ["林渊走在官道上：“前面就是城门。”", "陈烬站在官道旁：“前面就是城门。”"],
      ["林渊讲起道理：“此举不妥。”", "陈烬摆出规矩：“此举不妥。”"],
      ["林渊参悟剑道与修道多年：“破！”", "陈烬研习剑术多年：“破！”"],
      ["林渊穿过街道与通道闻到味道：“小心毒烟。”", "陈烬沿着窄巷前行：“小心毒烟。”"],
      ["林渊难道忘了步道上的魔道与正道霸道禁制：“快退！”", "陈烬想起旧日禁制：“快退！”"],
    ]
    for (const [orig, rev] of nonDialogueDaoCases) {
      const res = checkSemanticPreservation(orig, rev, { characterNames: ["林渊", "陈烬"] })
      expect(res.violations.some((v) => v.kind === "attribution_changed"), orig).toBe(false)
    }

    // 真实对话归属替换（含“道：”与“低声道：”）仍严格 P0 阻断
    const bareDaoSwapped = checkSemanticPreservation(
      "林渊道：“今夜出发。”",
      "陈烬道：“今夜出发。”",
      { characterNames: ["林渊", "陈烬"] },
    )
    expect(bareDaoSwapped.hasP0Block).toBe(true)
    expect(bareDaoSwapped.violations.some((v) => v.kind === "attribution_changed")).toBe(true)
  })
})
