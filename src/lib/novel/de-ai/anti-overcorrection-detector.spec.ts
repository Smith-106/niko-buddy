// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { describe, expect, it } from "vitest"
import { compareOvercorrectionDelta, detectAntiOvercorrection } from "./anti-overcorrection-detector"
import { slopScore } from "./mechanical-slop-detector"

describe("anti-overcorrection-detector (W1-4)", () => {
  it("空文本与正常叙事零误报", () => {
    expect(detectAntiOvercorrection("   \n\n  ")).toEqual({
      penalty: 0,
      hits: [],
      maxShortSentenceRun: 0,
      endingAphorismCount: 0,
    })

    const normal = [
      "林渊沿着青石阶梯缓步走下地窖，手里提着一盏快要熄灭的油灯，火苗在潮湿的风里轻轻晃动。",
      "墙角堆着几口蒙尘的樟木箱子，他蹲下身检查锁孔，发现铜锁表面有几道新留下的划痕。",
    ].join("\n")
    const res = detectAntiOvercorrection(normal)
    expect(res.penalty).toBe(0)
    expect(res.hits).toHaveLength(0)
    expect(res.endingAphorismCount).toBe(0)
  })

  it("检测非对白段落中连续 >=4 句 (warn) 与 >=6 句 (high) 超短碎句塌陷", () => {
    const warnText = "风起了。雨落了。灯灭了。门开了。随后林渊迈步走进了空荡荡的大堂，环顾四周的雕花木柱。"
    const warnRes = detectAntiOvercorrection(warnText)
    expect(warnRes.maxShortSentenceRun).toBe(4)
    expect(warnRes.hits).toHaveLength(1)
    expect(warnRes.hits[0]).toMatchObject({
      kind: "fragmented_short_sentence_run",
      severity: "warn",
      paragraphIndex: 1,
    })
    expect(warnRes.penalty).toBe(0.45)

    const highText = "风停了。云散了。月落了。霜降了。剑出鞘。血溅石。"
    const highRes = detectAntiOvercorrection(highText)
    expect(highRes.maxShortSentenceRun).toBe(6)
    expect(highRes.hits[0]!.severity).toBe("high")
    expect(highRes.penalty).toBe(0.8)
  })

  it("纯对白行、纯标点段与引号主导对白段跳过碎句与说教误判", () => {
    const dialogueOnly = [
      "“别动。”“快走。”“小心。”“闭嘴。”“跟上。”",
      "林渊喊道：“人生就是这样！”",
      "林渊慢慢走近，低声道：“别慌，一切都还没结束。”",
      "。。。",
      "林渊停住脚步。……。继续往前走去，沿着长廊拐进了偏殿。",
    ].join("\n")
    const res = detectAntiOvercorrection(dialogueOnly)
    expect(res.hits).toHaveLength(0)
    expect(res.penalty).toBe(0)
  })

  it("检测段末 (warn) 与章末 (high) 说教金句收尾", () => {
    const text = [
      "林渊收起长剑，转身走入雨幕。这或许就是背叛的代价。",
      "雨越下越大，整座古城陷入寂静。一切都才刚刚开始。",
    ].join("\n")
    const res = detectAntiOvercorrection(text)
    expect(res.endingAphorismCount).toBe(2)
    expect(res.hits).toHaveLength(2)
    expect(res.hits[0]).toMatchObject({
      kind: "moralizing_aphorism_ending",
      severity: "warn",
      paragraphIndex: 1,
    })
    expect(res.hits[1]).toMatchObject({
      kind: "moralizing_aphorism_ending",
      severity: "high",
      paragraphIndex: 2,
    })
    expect(res.penalty).toBe(1.25)
  })

  it("compareOvercorrectionDelta 准确识别润色引入的新增退化", () => {
    const before = "林渊收起长剑，低头看了一眼石阶上的积水，没有再回头。"
    const after = "风停了。雨歇了。剑入鞘。人远去。这或许就是成长的宿命。"
    const delta = compareOvercorrectionDelta(before, after)
    expect(delta.regressed).toBe(true)
    expect(delta.penaltyDelta).toBeGreaterThan(0)
    expect(delta.addedHitsCount).toBe(2)

    const cleanDelta = compareOvercorrectionDelta(before, before)
    expect(cleanDelta.regressed).toBe(false)
    expect(cleanDelta.addedHitsCount).toBe(0)
    expect(cleanDelta.rawPenaltyDelta).toBe(0)
    expect(cleanDelta.addedHighHitsCount).toBe(0)
  })

  it("AI-P1-2: 精准识别 warn->high 升级、3.0 上限后的新增 high 命中与未增 high 的微小 rawPenaltyDelta", () => {
    // 1) warn (4 碎句 = 0.45) 升级为 high (6 碎句 = 0.80): addedHitsCount=0 但 addedHighHitsCount=1, rawPenaltyDelta=0.35
    const warnBefore = "风起了。雨落了。灯灭了。门开了。随后林渊缓步走进大厅。"
    const highAfter = "风起了。雨落了。灯灭了。门开了。夜色沉。寒意生。随后林渊缓步走进大厅。"
    const escalated = compareOvercorrectionDelta(warnBefore, highAfter)
    expect(escalated.addedHitsCount).toBe(0)
    expect(escalated.addedHighHitsCount).toBe(1)
    expect(escalated.rawPenaltyDelta).toBe(0.35)
    expect(escalated.regressed).toBe(true)

    // 2) 满 3.0 惩罚上限（4 个 high = raw 3.20, capped 3.00）后再添 1 个 high (raw 4.00, capped 3.00)
    const pHigh = (seed: string) => `${seed}一。${seed}二。${seed}三。${seed}四。${seed}五。${seed}六。`
    const cappedBefore = [pHigh("甲"), pHigh("乙"), pHigh("丙"), pHigh("丁"), "随后林渊沿着青石长廊缓步走进密室。"].join("\n")
    const cappedAfter = [pHigh("甲"), pHigh("乙"), pHigh("丙"), pHigh("丁"), pHigh("戊")].join("\n")
    const cappedDelta = compareOvercorrectionDelta(cappedBefore, cappedAfter)
    expect(cappedDelta.penaltyDelta).toBe(0)
    expect(cappedDelta.rawPenaltyDelta).toBe(0.8)
    expect(cappedDelta.addedHighHitsCount).toBe(1)
    expect(cappedDelta.regressed).toBe(true)

    // 3) 润色前已有 2 high (1.60)，润色后保留 1 high + 降级 1 warn + 新增 1 warn (1.70)：rawPenaltyDelta=0.10, addedHighHitsCount=0
    const preHighBefore = [pHigh("甲"), pHigh("乙"), "随后林渊提着油灯缓步检查墙角木箱。"].join("\n")
    const preHighAfter = [
      pHigh("甲"),
      "乙一。乙二。乙三。乙四。随后走廊里传来一阵轻微的脚步声。",
      "灯晃。廊暗。室静。箱旧。随后林渊俯身检查墙角木箱。",
    ].join("\n")
    const minorDelta = compareOvercorrectionDelta(preHighBefore, preHighAfter)
    expect(minorDelta.addedHighHitsCount).toBe(0)
    expect(minorDelta.rawPenaltyDelta).toBe(0.1)
    expect(minorDelta.regressed).toBe(true)
  })

  it("slopScore 仅通过可选字段挂载 overcorrectionPenalty/Hits，不污染 slopPenalty 基线", () => {
    const text = "风停了。云散了。月落了。霜降了。原来有些东西从来都不是巧合。"
    const report = slopScore(text)
    expect(report.slopPenalty).toBe(0)
    expect(report.overcorrectionPenalty).toBeGreaterThan(0)
    expect(report.overcorrectionHits?.length).toBeGreaterThanOrEqual(2)

    const clean = slopScore("林渊推开门，屋里没有点灯，只有冷风吹过木桌上的青铜钥匙。")
    expect(clean.overcorrectionPenalty).toBeUndefined()
    expect(clean.overcorrectionHits).toBeUndefined()
  })
})
