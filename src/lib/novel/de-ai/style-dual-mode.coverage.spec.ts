import { describe, expect, it } from "vitest"
import type { BookStyleProfile } from "../book-analysis/types"
import type { StyleExemplar } from "./style-exemplars-loader"
import {
  evaluateStyleCandidateMetrics,
  evaluateStyleDimensions24,
  extractDualModeSamples,
  selectDualModeExemplars,
} from "./style-dual-mode"

const COLLOQUIAL_BASE =
  "「你咋又回来啦？门锁不是刚换过嘛！」他冷哼道：「少来这套，快走吧！」"
const NARRATIVE_BASE =
  "深秋的冷雨沿着青石阶缓缓流淌，远处檐角悬着的旧灯笼在夜风里轻轻晃动，将巷口斑驳的界碑映得忽明忽暗，而林默沉默地穿过空无一人的长街。"

function makeProfile(overrides: Partial<BookStyleProfile> = {}): BookStyleProfile {
  return {
    schemaVersion: 1,
    generatedAt: 1,
    sampledChapterIds: ["ch1"],
    narrativeDensity: "中",
    descriptionWeight: "适中",
    emotionRendering: "直抒胸臆",
    sentenceStyle: "长句舒展",
    rhetoricDensity: "华丽铺陈",
    transitionStyle: "自然",
    narrativeVoice: "第三人称",
    dialogueStyle: "平实",
    thematicHabits: "写实",
    constitution: "1. 保持自然",
    samples: [],
    ...overrides,
  }
}

describe("style-dual-mode branch coverage", () => {
  it("evaluateStyleCandidateMetrics covers zero-sentence punctuation and short/medium length bonuses", () => {
    const punctOnly = evaluateStyleCandidateMetrics("。。。！！！")
    expect(punctOnly.avgSentenceLen).toBe(0)
    expect(punctOnly.shortSentenceRatio).toBe(0)
    expect(punctOnly.longSentenceRatio).toBe(0)

    const medium = evaluateStyleCandidateMetrics("冷风吹过破旧巷口，铁门吱呀作响。")
    expect(medium.avgSentenceLen).toBeGreaterThan(0)
    expect(medium.qualityScore).toBeGreaterThan(0)
  })

  it("selectDualModeExemplars and extractDualModeSamples cover defaults, clipping, and tie-breaking sort", () => {
    const exemplars: StyleExemplar[] = [
      { exemplarId: "c-old", chapterId: "ch1", text: COLLOQUIAL_BASE, markType: "voice", createdAt: "2026-12-01T00:00:00Z" },
      { exemplarId: "c-new", chapterId: "ch1", text: COLLOQUIAL_BASE, markType: "voice", createdAt: "2026-12-02T00:00:00Z" },
      { exemplarId: "c-low", chapterId: "ch1", text: "走吧。", markType: "voice", createdAt: "2026-12-03T00:00:00Z" },
      { exemplarId: "n-old", chapterId: "ch1", text: NARRATIVE_BASE, markType: "style", createdAt: "2026-12-01T00:00:00Z" },
      { exemplarId: "n-new", chapterId: "ch1", text: NARRATIVE_BASE, markType: "style", createdAt: "2026-12-02T00:00:00Z" },
      { exemplarId: "n-low", chapterId: "ch1", text: `${NARRATIVE_BASE}值得一提的是总而言之。`, markType: "style", createdAt: "2026-12-03T00:00:00Z" },
    ]

    const defaults = selectDualModeExemplars(exemplars)
    expect(defaults.colloquialShortBeat[0]?.exemplarId).toBe("c-new")
    expect(defaults.narrativeLongSentence[0]?.exemplarId).toBe("n-new")
    expect(defaults.colloquialShortBeat).toHaveLength(2)

    const clipped = selectDualModeExemplars(exemplars, { maxCharsPerExemplar: 10 })
    expect(clipped.colloquialShortBeat[0]?.text.length).toBe(10)

    const extractedDefault = extractDualModeSamples(`${COLLOQUIAL_BASE}\n\n${NARRATIVE_BASE}`)
    expect(extractedDefault.colloquialShortBeat[0]?.chapterId).toBe("sample")
  })

  it("evaluateStyleDimensions24 covers blank text, punctuation-only, tiny CJK, repeated openers, and rhetoric constraint", () => {
    const blank = evaluateStyleDimensions24("   ")
    expect(blank.metrics.avgSentenceLength).toBe(0)
    expect(blank.metrics.lexicalDiversity).toBe(0)

    const punctOnly = evaluateStyleDimensions24("。。。！？")
    expect(punctOnly.metrics.avgSentenceLength).toBe(0)
    expect(punctOnly.metrics.sentenceLengthVariance).toBe(0)
    expect(punctOnly.metrics.shortBeatRatio).toBe(0)
    expect(punctOnly.metrics.longSentenceRatio).toBe(0)
    expect(punctOnly.metrics.interrogativeExclamativeRatio).toBe(0)
    expect(punctOnly.metrics.lexicalDiversity).toBe(0)

    const tinyCjk = evaluateStyleDimensions24("风来了。")
    expect(tinyCjk.metrics.lexicalDiversity).toBe(1)

    const repeated = evaluateStyleDimensions24("林默抬头看天。林默转身离去。林默拔剑出鞘。")
    expect(repeated.metrics.repetitionRate).toBe(1)

    // 基线无短句/克制/动作关键词且 samples 缺省
    const profileNoSamples = makeProfile()
    delete (profileNoSamples as { samples?: string[] }).samples
    const noConstraintReport = evaluateStyleDimensions24(NARRATIVE_BASE, profileNoSamples)
    expect(noConstraintReport.dimensions[0]?.baselineValue).toBeUndefined()

    // 触发克制修辞约束告警
    const simileHeavy = "他仿佛狂风，宛如闪电，犹如猛虎，好似惊雷，像是烈火，如同寒冰。"
    const restrainedReport = evaluateStyleDimensions24(
      simileHeavy,
      makeProfile({ rhetoricDensity: "克制" }),
    )
    expect(restrainedReport.warnings.some((w) => w.includes("克制修辞约束"))).toBe(true)
  })
})
