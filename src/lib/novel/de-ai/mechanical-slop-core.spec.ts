import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import {
  coefficientOfVariation,
  countOccurrences,
  hasSevereProperNounViolation,
  isNearMatchAlteration,
  slopScore,
  verifyProperNounInvariance,
  type ProperNounInvarianceResult,
} from "./mechanical-slop-core"

describe("mechanical-slop-core — 零 @/ 边界与专名频次守恒", () => {
  it("源码严格零 @/ 导入，仅保留 ./normalize-source-text 与 ../genre-profile 纯相对导入且零 LLM 依赖", () => {
    const src = readFileSync(resolve(__dirname, "mechanical-slop-core.ts"), "utf-8")
    const importLines = src.match(/^\s*import\s+[\s\S]*?from\s+["'][^"']+["']/gm) ?? []
    expect(importLines).toHaveLength(2)
    expect(importLines[0]).toContain("./normalize-source-text")
    expect(importLines[1]).toContain("../genre-profile")
    expect(src).not.toMatch(/from\s+["']@\//)
    expect(src).not.toMatch(/\bawait\s+(?:streamChat|invoke)\b/)
    const genreSrc = readFileSync(resolve(__dirname, "../genre-profile.ts"), "utf-8")
    expect(genreSrc).not.toMatch(/from\s+["']@\//)
    expect(genreSrc).not.toMatch(/\bawait\s+(?:streamChat|invoke)\b/)
  })

  it("S0002 局部篡改：林远(x3) -> 林墨(x2) + 父亲林远(x1) 被精准拦截", () => {
    const before = "林远走出东头古董铺，那是父亲林远的字，林远握紧了旧册。"
    const after = "林墨走出东头古董铺，那是父亲林远的字，林墨握紧了旧册。"
    const res: ProperNounInvarianceResult = verifyProperNounInvariance(before, after, ["林远"])
    expect(res.invariant).toBe(false)
    expect(res.dropped).toContain("林远(3->1)")
    expect(res.altered).toContain("林远")
    expect(res.preserved).not.toContain("林远")
    expect(res.summary).toContain("林远(3->1)")
  })

  it("纯次数减少但无近形替身字时不误报 altered，仍判 dropped 失败", () => {
    const before = "林远推开门。林远走上石阶。"
    const after = "林远推开门。他走上石阶。"
    const res = verifyProperNounInvariance(before, after, ["林远"])
    expect(res.invariant).toBe(false)
    expect(res.dropped).toEqual(["林远(2->1)"])
    expect(res.altered).toEqual([])
  })

  it("全量丢失/近形篡改/凭空新增与全量保留通过路径", () => {
    const before = "林渊带着青铜钥匙走进黑石镇。"
    const preserved = "林渊攥紧青铜钥匙，快步走进黑石镇；林渊抬头看天。"
    const okRes = verifyProperNounInvariance(before, preserved, ["林渊", "青铜钥匙", "黑石镇"])
    expect(okRes.invariant).toBe(true)
    expect(okRes.preserved).toEqual(["林渊", "青铜钥匙", "黑石镇"])
    expect(okRes.dropped).toEqual([])
    expect(okRes.altered).toEqual([])
    expect(okRes.addedUnknown).toEqual([])

    const mutated = "林远攥紧红铜钥匙走进黑石镇，身后跟着沈鸢。"
    const failRes = verifyProperNounInvariance(before, mutated, ["林渊", "青铜钥匙", "黑石镇", "沈鸢"])
    expect(failRes.invariant).toBe(false)
    expect(failRes.dropped).toEqual(expect.arrayContaining(["林渊", "青铜钥匙"]))
    expect(failRes.altered).toEqual(expect.arrayContaining(["林渊", "青铜钥匙"]))
    expect(failRes.preserved).toEqual(["黑石镇"])
    expect(failRes.addedUnknown).toEqual(["沈鸢"])
  })

  it("isNearMatchAlteration 对精确原词无误报，对近形替身精确命中", () => {
    expect(isNearMatchAlteration("林渊", "林渊带着青铜钥匙走了。")).toBe(false)
    expect(isNearMatchAlteration("林渊", "林远带着青铜钥匙走了。")).toBe(true)
    expect(isNearMatchAlteration("青铜钥匙", "他取出红铜钥匙。")).toBe(true)
    expect(isNearMatchAlteration("青铜钥匙", "他取出青铜钥。")).toBe(true)
    expect(isNearMatchAlteration("单", "单独行动")).toBe(false)
  })

  it("countOccurrences 空串与 coefficientOfVariation 零/负/正均值边界", () => {
    expect(countOccurrences("abc", "")).toBe(0)
    expect(coefficientOfVariation([0, 0])).toBe(0)
    expect(coefficientOfVariation([-2, -4])).toBe(0)
    expect(coefficientOfVariation([2, 4])).toBeGreaterThan(0)
  })

  it("BUG-18 回归：原文已有的同首字常词（陈气/周干事）不误报 altered，代词减频不构成 Stage 5 严重破坏", () => {
    const before = "陈屿撬开铜筒，一股陈气涌出。陈屿合上日志。周衡走上塔梯，陈屿说周干事请坐。"
    const after = "陈屿撬开铜筒，一股陈气涌出。他合上日志。周衡走上塔梯，他答周干事请坐，并记下第七灯塔。"
    const res = verifyProperNounInvariance(before, after, ["陈屿", "周衡", "第七灯塔"])
    expect(res.altered).toEqual([])
    expect(res.dropped).toEqual(["陈屿(3->1)"])
    expect(res.addedUnknown).toEqual(["第七灯塔"])
    expect(hasSevereProperNounViolation(res)).toBe(false)

    // 真实近形篡改或完全消失仍判定为严重破坏
    const tampered = verifyProperNounInvariance(
      "陈屿撬开铜筒。陈屿合上日志。",
      "陈明撬开铜筒。陈屿合上日志。",
      ["陈屿"],
    )
    expect(tampered.altered).toEqual(["陈屿"])
    expect(hasSevereProperNounViolation(tampered)).toBe(true)

    const vanished = verifyProperNounInvariance(
      "陈屿推开门。",
      "他推开门。",
      ["陈屿"],
    )
    expect(hasSevereProperNounViolation(vanished)).toBe(true)

    // 3+ 字专名在提供 residualBefore 时走词干频次对比，且从未出现过的专名静默跳过
    expect(isNearMatchAlteration("黑石镇", "他回到了黑石城。", "黑石镇外有黑石城。")).toBe(false)
    expect(isNearMatchAlteration("黑石镇", "他回到了黑石城，走进黑石城。", "黑石镇外有黑石城。")).toBe(true)
    const unseen = verifyProperNounInvariance("林渊走过石桥。", "林渊走过石桥。", ["林渊", "从未出现的专名"])
    expect(unseen.invariant).toBe(true)
    expect(unseen.preserved).toEqual(["林渊"])
  })

  it("Issue #216-5: slopScore 剥离 YAML frontmatter，防止 --- 与 summary 污染破折号和分句统计", () => {
    const cleanBody = "暮色沉沉，青石巷里灯笼摇曳。周守业推开木门，将账册放上红漆桌面。"
    const withFrontmatter = [
      "---",
      'title: "第12章 暗涌"',
      'summary: "这一切显然很复杂。事实上毫无疑问，总而言之局面微妙。"',
      "tags:",
      "  - 权谋",
      "---",
      cleanBody,
    ].join("\n")

    const bodyReport = slopScore(cleanBody)
    const fmReport = slopScore(withFrontmatter)

    expect(fmReport.emDashCount).toBe(0)
    expect(fmReport.tier1Hits).toEqual(bodyReport.tier1Hits)
    expect(fmReport.tier2Hits).toEqual(bodyReport.tier2Hits)
    expect(fmReport.sentenceLengthCV).toBeCloseTo(bodyReport.sentenceLengthCV, 6)
    expect(fmReport.slopPenalty).toBe(bodyReport.slopPenalty)
  })

  it("Issue #216-5: 2 字专名「林渊」vs 同姓常词「林深/林深处/山林深处/林间」不误报篡改与回滚", () => {
    expect(isNearMatchAlteration("林渊", "他步入林深处，只见雾气弥漫。")).toBe(false)
    expect(isNearMatchAlteration("林渊", "山林深处传来钟声，林间微风拂过。")).toBe(false)
    expect(isNearMatchAlteration("林渊", "林深雾重，前路难辨。")).toBe(false)

    const before = "林渊推开木门。林渊快步走进密林。"
    const after = "林渊推开木门。他快步步入林深处，林间雾气渐浓。"
    const res = verifyProperNounInvariance(before, after, ["林渊"])
    expect(res.altered).toEqual([])
    expect(hasSevereProperNounViolation(res)).toBe(false)

    // 真实 2 字专名篡改（林渊 -> 林远）仍须精准捕获
    const tampered = verifyProperNounInvariance(before, "林远推开木门。他快步走进密林。", ["林渊"])
    expect(tampered.altered).toEqual(["林渊"])
    expect(hasSevereProperNounViolation(tampered)).toBe(true)
  })
})
