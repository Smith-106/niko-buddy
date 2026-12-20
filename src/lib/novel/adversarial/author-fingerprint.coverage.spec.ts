import { describe, expect, it } from "vitest"
import {
  evaluateFingerprintDriftGate,
  extractAuthorFingerprint,
  type AuthorFingerprint,
} from "./author-fingerprint"

describe("author-fingerprint extra branch coverage", () => {
  it("handles text with no punctuation and string candidate in evaluateFingerprintDriftGate", () => {
    const noPunct = extractAuthorFingerprint("纯文本无标点")
    expect(noPunct.punctuationDensity).toBe(0)
    expect(noPunct.sampleSize).toBe(1)

    const baseline = extractAuthorFingerprint("风吹过山谷。雨落在石阶上。他低头看剑。")
    const passed = evaluateFingerprintDriftGate(baseline, "风吹过山谷。雨落在石阶上。他低头看剑。")
    expect(passed.passed).toBe(true)
    expect(passed.severity).toBe("none")
  })

  it("covers warning-only drift branches, optional field fallbacks, and zero baseline metrics", () => {
    const baseWithoutOptional: AuthorFingerprint = {
      meanSentenceLength: 20,
      sentenceLengthStd: 4,
      punctuationDensity: 40,
      dialogueRatio: 0.2,
      meanParagraphLength: 80,
      sampleSize: 10,
    }
    const mildLenWarn: AuthorFingerprint = {
      meanSentenceLength: 29, // 45% > 35% and <= 56% -> warning
      sentenceLengthStd: 4,
      punctuationDensity: 40,
      dialogueRatio: 0.2,
      meanParagraphLength: 80,
      sampleSize: 10,
    }
    const rLen = evaluateFingerprintDriftGate(baseWithoutOptional, mildLenWarn)
    expect(rLen.severity).toBe("warning")
    expect(rLen.driftedMetrics[0]?.severity).toBe("warning")

    const mildDlgWarn: AuthorFingerprint = {
      ...baseWithoutOptional,
      dialogueRatio: 0.4, // 0.20 > 0.15 and <= 0.24 -> warning
    }
    expect(evaluateFingerprintDriftGate(baseWithoutOptional, mildDlgWarn).driftedMetrics[0]?.severity).toBe("warning")

    const mildColloqWarn: AuthorFingerprint = {
      ...baseWithoutOptional,
      colloquialPerK: 15, // 15 > 12 and <= 19.2 -> warning
    }
    expect(evaluateFingerprintDriftGate(baseWithoutOptional, mildColloqWarn).driftedMetrics[0]?.severity).toBe("warning")

    const mildPunctWarn: AuthorFingerprint = {
      ...baseWithoutOptional,
      punctuationDensity: 58, // 45% > 35% and <= 56% -> warning
    }
    expect(evaluateFingerprintDriftGate(baseWithoutOptional, mildPunctWarn).driftedMetrics[0]?.severity).toBe("warning")

    const mildOverallWarn: AuthorFingerprint = {
      meanSentenceLength: 26,
      sentenceLengthStd: 6.5,
      punctuationDensity: 52,
      dialogueRatio: 0.3,
      meanParagraphLength: 105,
      sampleSize: 10,
    }
    const rOverall = evaluateFingerprintDriftGate(baseWithoutOptional, mildOverallWarn)
    expect(rOverall.driftedMetrics.some((d) => d.metric === "overall" && d.severity === "warning")).toBe(true)

    const zeroBaseline: AuthorFingerprint = {
      meanSentenceLength: 0,
      sentenceLengthStd: 0,
      punctuationDensity: 0,
      dialogueRatio: 0,
      meanParagraphLength: 0,
      sampleSize: 1,
    }
    const rZero = evaluateFingerprintDriftGate(zeroBaseline, baseWithoutOptional)
    expect(rZero.overallDrift).toBe(0)
  })
})
