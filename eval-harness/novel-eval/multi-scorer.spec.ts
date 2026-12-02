import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import {
  computeMae,
  computeMedian,
  computeSpearmanRankCorrelation,
  computeTrimmedMean,
  evaluateMultiScorerDataset,
  type HumanTruthSample,
  type ScorerBallot,
} from "./multi-scorer"

const HERE = dirname(fileURLToPath(import.meta.url))
const BALLOTS_FIXTURE = join(HERE, "fixtures", "multi-scorer-ballots.fixture.json")
const HUMAN_TRUTH_FIXTURE = join(HERE, "fixtures", "human-truth-sample.fixture.json")

describe("multi-scorer 离线多评分器与人工真值统计内核", () => {
  it("computeMedian 与 computeTrimmedMean 正确处理奇偶长度与截尾去极值", () => {
    expect(computeMedian([])).toBeNull()
    expect(computeMedian([7, 9, 8])).toBe(8)
    expect(computeMedian([7, 8, 9, 10])).toBe(8.5)
    expect(computeTrimmedMean([1, 7, 8, 9, 100], 0.2)).toBe(8)
    expect(computeTrimmedMean([8, 9])).toBe(8.5)
  })

  it("computeSpearmanRankCorrelation 正确计算单调正相关、并列秩与退化边界", () => {
    expect(computeSpearmanRankCorrelation([1, 2], [1, 2])).toBeNull()
    expect(computeSpearmanRankCorrelation([5, 5, 5], [1, 2, 3])).toBeNull()
    expect(computeSpearmanRankCorrelation([7.0, 8.0, 9.0, 9.5], [7.2, 8.1, 8.8, 9.4])).toBe(1)
    const tied = computeSpearmanRankCorrelation([7, 8, 8, 9], [7, 8, 8, 9])
    expect(tied).toBe(1)
    expect(computeMae([8, 9, 7], [7.5, 8.5, 7])).toBe(0.333)
  })

  it("P0 一票否决不得被高文学分覆盖，且 productHardGate 恒为 false", () => {
    const ballots: ScorerBallot[] = [
      {
        chapterId: "ch-p0",
        scorerId: "s1",
        p0ConsistencyFailed: true,
        scores: { overall: 9.8, thrill: 9.8, pacing: 9.7 },
      },
      {
        chapterId: "ch-p0",
        scorerId: "s2",
        p0ConsistencyFailed: false,
        scores: { overall: 9.6, thrill: 9.5, pacing: 9.5 },
      },
      {
        chapterId: "ch-p0",
        scorerId: "s3",
        p0ConsistencyFailed: false,
        scores: { overall: 9.7, thrill: 9.6, pacing: 9.6 },
      },
    ]
    const report = evaluateMultiScorerDataset({ ballots })
    expect(report.productHardGate).toBe(false)
    expect(report.gatePriority).toBe("Consistency(P0) > Anti-AI(P1) > Quality(P2)")
    expect(report.p0VetoedChapters).toEqual(["ch-p0"])
    expect(report.chapters[0]!.verdict).toBe("blocked_by_p0")
    expect(report.chapters[0]!.rawOverallMedian).toBe(9.7)
  })

  it("加载内置 fixtures 并输出人工真值偏差校准、两两 Spearman 与 thrill/pacing 专项诊断", () => {
    const ballots = JSON.parse(readFileSync(BALLOTS_FIXTURE, "utf8")) as ScorerBallot[]
    const humanDoc = JSON.parse(readFileSync(HUMAN_TRUTH_FIXTURE, "utf8")) as {
      samples: HumanTruthSample[]
    }

    const report = evaluateMultiScorerDataset({
      ballots,
      humanTruth: humanDoc.samples,
    })

    expect(report.chapterCount).toBe(5)
    expect(report.scorerIds).toEqual(["rubric-claude-stub", "rubric-deepseek-stub", "rubric-qwen-stub"])
    expect(report.p0VetoedChapters).toEqual(["ch-004"])
    expect(report.humanCalibration.sampleCount).toBe(5)
    expect(report.humanCalibration.dimensions.overall.meanBias).toBeGreaterThan(0)
    expect(report.humanCalibration.dimensions.overall.spearman).toBe(1)
    expect(report.corpusSummary.calibratedOverallMedian).not.toBeNull()
    expect(report.corpusSummary.calibratedOverallMedian!).toBeLessThan(report.corpusSummary.overallMedian!)

    expect(report.targetedDiagnostics.thrill.belowTargetChapters.map((c) => c.chapterId)).toEqual(["ch-002", "ch-005"])
    expect(report.targetedDiagnostics.pacing.belowTargetChapters.map((c) => c.chapterId)).toEqual(["ch-002", "ch-005"])
    expect(report.pairwiseAgreement.every((pair) => pair.spearman === 1)).toBe(true)
  })
})
