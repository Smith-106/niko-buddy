/**
 * author-fingerprint.spec.ts — v2.6.4 V-07 验收
 *
 * 覆盖：原笔指纹抽取（句长/标点/对话/段落）+ 漂移检测
 */
import { describe, expect, it } from "vitest"
import {
  evaluateFingerprintDriftGate,
  extractAuthorFingerprint,
  fingerprintDrift,
  splitSentences,
} from "./author-fingerprint"

describe("V-07 原笔指纹 — 抽取", () => {
  it("句切分（中文标点）", () => {
    expect(splitSentences("第一句。第二句！第三句？")).toHaveLength(3)
    expect(splitSentences("   ")).toHaveLength(0)
  })

  it("指纹字段齐全 + 样本量正确", () => {
    const fp = extractAuthorFingerprint("他推开门。月光洒进来。他愣住了。")
    expect(fp.sampleSize).toBe(3)
    expect(fp.meanSentenceLength).toBeGreaterThan(0)
    expect(fp.avgSentenceLen).toBe(fp.meanSentenceLength)
    expect(fp.sentenceLengthStd).toBeGreaterThanOrEqual(0)
    expect(fp.punctuationDensity).toBeGreaterThan(0)
    expect(fp.dialogueRatio).toBeGreaterThanOrEqual(0)
    expect(fp.colloquialPerK).toBeGreaterThanOrEqual(0)
    expect(fp.meanParagraphLength).toBeGreaterThan(0)
  })

  it("空文本返回零指纹", () => {
    const fp = extractAuthorFingerprint("")
    expect(fp.sampleSize).toBe(0)
    expect(fp.meanSentenceLength).toBe(0)
    expect(fp.avgSentenceLen).toBe(0)
    expect(fp.colloquialPerK).toBe(0)
  })

  it("对话占比（引号内字符，兼容直角引号与中西文引号）+ 口语密度", () => {
    const fpAscii = extractAuthorFingerprint('"你好。"他说。')
    expect(fpAscii.dialogueRatio).toBeGreaterThan(0)
    const fpZh = extractAuthorFingerprint("「你咋又来了嘛！」她喊道：「少废话呗！」")
    expect(fpZh.dialogueRatio).toBeGreaterThan(0.5)
    expect(fpZh.colloquialPerK).toBeGreaterThan(0)
  })
})

describe("V-07 原笔指纹 — 漂移检测与结构化门控", () => {
  it("同文本漂移为 0，门控通过", () => {
    const fp = extractAuthorFingerprint("他推开门。月光洒进来。他愣住了。")
    expect(fingerprintDrift(fp, fp)).toBeCloseTo(0, 10)
    const gate = evaluateFingerprintDriftGate(fp, fp)
    expect(gate.passed).toBe(true)
    expect(gate.severity).toBe("none")
    expect(gate.driftedMetrics).toEqual([])
  })

  it("风格差异 → 漂移 > 0，evaluateFingerprintDriftGate 产结构化 driftedMetrics 告警", () => {
    const baseline = extractAuthorFingerprint("「咋回事呀？」他推开门。「别闹呗！」月光洒进来。他愣住了。")
    const drifted = extractAuthorFingerprint(
      "他推开门，看见满屋清冷月光沿着廊柱倾泻而下，久久沉默地凝望着眼前空荡荡的木桌，仿佛时间都在这一刻凝滞下来。",
    )
    expect(fingerprintDrift(drifted, baseline)).toBeGreaterThan(0)
    const gate = evaluateFingerprintDriftGate(baseline, drifted)
    expect(gate.passed).toBe(false)
    expect(gate.severity).not.toBe("none")
    expect(gate.driftedMetrics.some((d) => d.metric === "avgSentenceLen")).toBe(true)
    expect(gate.driftedMetrics.some((d) => d.metric === "dialogueRatio")).toBe(true)
    expect(gate.driftedMetrics.some((d) => d.metric === "colloquialPerK")).toBe(true)
  })

  it("空基线返回 0（无参照不告警）", () => {
    const empty = extractAuthorFingerprint("")
    const fp = extractAuthorFingerprint("他推开门。")
    expect(fingerprintDrift(fp, empty)).toBe(0)
    expect(evaluateFingerprintDriftGate(empty, fp).passed).toBe(true)
  })
})
