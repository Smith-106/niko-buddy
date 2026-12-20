import { describe, expect, it } from "vitest"
import {
  evaluateStyleDimensions24,
  extractDualModeSamples,
  selectDualModeExemplars,
} from "./style-dual-mode"
import type { StyleExemplar } from "./style-exemplars-loader"
import type { BookStyleProfile } from "../book-analysis/types"

const COLLOQUIAL_TEXT =
  "「你咋又回来啦？门锁不是刚换过嘛！」他一脚踹开破木凳，冷哼道：「少来这套！行不行给个痛快话呗，别磨蹭了！」"
const NARRATIVE_TEXT =
  "深秋的冷雨沿着青石阶缓缓流淌，远处檐角悬着的旧灯笼在夜风里轻轻晃动，将巷口那块斑驳的界碑映得忽明忽暗，而林默只是按住腰间缠着布条的铁剑，沉默地穿过空无一人的长街。"

describe("MOD-03-core 双态文风样本模型与 24 维自审", () => {
  it("selectDualModeExemplars 固定配对输出 colloquialShortBeat 与 narrativeLongSentence", () => {
    const exemplars: StyleExemplar[] = [
      { exemplarId: "c1", chapterId: "ch1", text: COLLOQUIAL_TEXT, markType: "voice", createdAt: "2026-12-01T00:00:00Z" },
      { exemplarId: "n1", chapterId: "ch1", text: NARRATIVE_TEXT, markType: "style", createdAt: "2026-12-01T00:01:00Z" },
    ]
    const pair = selectDualModeExemplars(exemplars, { pairCount: 1 })
    expect(pair.hasCompletePair).toBe(true)
    expect(pair.colloquialShortBeat).toHaveLength(1)
    expect(pair.narrativeLongSentence).toHaveLength(1)
    expect(pair.paired).toHaveLength(2)
    expect(pair.paired[0]?.exemplarId).toBe("c1")
    expect(pair.paired[0]?.beatMode).toBe("colloquialShortBeat")
    expect(pair.paired[0]?.qualityScore).toBeGreaterThan(20)
    expect(pair.paired[1]?.exemplarId).toBe("n1")
    expect(pair.paired[1]?.beatMode).toBe("narrativeLongSentence")
  })

  it("extractDualModeSamples 从混合段落中抽取双态代表样本", () => {
    const mixed = `${COLLOQUIAL_TEXT}\n\n${NARRATIVE_TEXT}`
    const extracted = extractDualModeSamples(mixed, { chapterId: "ch5", perModeCount: 1 })
    expect(extracted.hasCompletePair).toBe(true)
    expect(extracted.colloquialShortBeat[0]?.metrics.dialogueRatio).toBeGreaterThan(0.2)
    expect(extracted.narrativeLongSentence[0]?.metrics.avgSentenceLen).toBeGreaterThan(25)
  })

  it("evaluateStyleDimensions24 产出严格 24 维档案结构并对照基线检测偏移", () => {
    const report = evaluateStyleDimensions24(NARRATIVE_TEXT)
    expect(report.dimensionCount).toBe(24)
    expect(report.dimensions).toHaveLength(24)
    expect(Object.keys(report.metrics)).toHaveLength(24)
    expect(report.overallAlignmentScore).toBeGreaterThan(70)

    const slopDrifted = "值得一提的是，总而言之，他不禁心中五味杂陈，嘴角勾起一抹冷笑，令人震惊的是这一切仿佛在诉说着某种意义上的宿命。"
    const driftedReport = evaluateStyleDimensions24(slopDrifted, report)
    expect(driftedReport.driftedDimensions.length).toBeGreaterThan(0)
    expect(driftedReport.warnings.some((w) => w.includes("AI套话"))).toBe(true)
    expect(driftedReport.overallAlignmentScore).toBeLessThan(report.overallAlignmentScore)
  })

  it("evaluateStyleDimensions24 支持 BookStyleProfile 文本约束与 samples 基线", () => {
    const profile: BookStyleProfile = {
      schemaVersion: 1,
      generatedAt: 1,
      sampledChapterIds: ["ch1"],
      narrativeDensity: "高",
      descriptionWeight: "克制",
      emotionRendering: "动作外显",
      sentenceStyle: "短句为主",
      rhetoricDensity: "克制比喻",
      transitionStyle: "直接",
      narrativeVoice: "第三人称",
      dialogueStyle: "口语",
      thematicHabits: "不抒情",
      constitution: "1. 短句",
      samples: [COLLOQUIAL_TEXT],
    }
    const againstProfile = evaluateStyleDimensions24(NARRATIVE_TEXT, profile)
    expect(againstProfile.warnings.some((w) => w.includes("短句约束"))).toBe(true)
  })
})
