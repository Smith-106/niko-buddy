/** C4 冒烟覆盖：src/lib/novel/control-plane/control-sentinels.ts（自动生成，核心行为由专项 spec 加深） */
import { describe, expect, it } from "vitest"
import { ROUTE_BRANCH_COUNT, ROUTE_ACTIONS, ARC_TRANSITION_STEPS, EXHAUSTIVE_COMBINATION_COUNT, EXHAUSTIVE_TIME_BUDGET_MS, ARBITER_CONSULT_LIMIT, HARD_FUSE_LIMIT, evaluateRevisionFuse, GATE_PRIORITY, ANTI_AI_MODES, ROUTE_SHELL_MODES, GATE_VERDICTS, DEFAULT_REVIEW_INTERVAL, ROUTE_STAGES, ROUTE_ROLES } from "./control-sentinels"
describe("control-sentinels.ts smoke", () => {
  it("exports ROUTE_BRANCH_COUNT", () => {
    expect(ROUTE_BRANCH_COUNT).toBeDefined()
  })
  it("exports ROUTE_ACTIONS", () => {
    expect(ROUTE_ACTIONS).toBeDefined()
  })
  it("exports ARC_TRANSITION_STEPS", () => {
    expect(ARC_TRANSITION_STEPS).toBeDefined()
  })
  it("exports EXHAUSTIVE_COMBINATION_COUNT", () => {
    expect(EXHAUSTIVE_COMBINATION_COUNT).toBeDefined()
  })
  it("exports EXHAUSTIVE_TIME_BUDGET_MS", () => {
    expect(EXHAUSTIVE_TIME_BUDGET_MS).toBeDefined()
  })
  it("exports ARBITER_CONSULT_LIMIT", () => {
    expect(ARBITER_CONSULT_LIMIT).toBeDefined()
  })
  it("exports HARD_FUSE_LIMIT", () => {
    expect(HARD_FUSE_LIMIT).toBeDefined()
  })
  it("exports GATE_PRIORITY", () => {
    expect(GATE_PRIORITY).toBeDefined()
  })
  it("exports ANTI_AI_MODES", () => {
    expect(ANTI_AI_MODES).toBeDefined()
  })
  it("exports ROUTE_SHELL_MODES", () => {
    expect(ROUTE_SHELL_MODES).toBeDefined()
  })
  it("exports GATE_VERDICTS", () => {
    expect(GATE_VERDICTS).toBeDefined()
  })
  it("exports DEFAULT_REVIEW_INTERVAL", () => {
    expect(DEFAULT_REVIEW_INTERVAL).toBeDefined()
  })
  it("exports ROUTE_STAGES", () => {
    expect(ROUTE_STAGES).toBeDefined()
  })
  it("exports ROUTE_ROLES", () => {
    expect(ROUTE_ROLES).toBeDefined()
  })
})

describe("Wave A evaluateRevisionFuse", () => {
  it("clamps base limit into [5, 15] and applies extension rounds", () => {
    const low = evaluateRevisionFuse({ currentRound: 5, configuredBaseLimit: 1 })
    expect(low.baseLimit).toBe(5)
    expect(low.effectiveLimit).toBe(5)
    expect(low.tripped).toBe(true)

    const high = evaluateRevisionFuse({ currentRound: 10, configuredBaseLimit: 99 })
    expect(high.baseLimit).toBe(15)
    expect(high.effectiveLimit).toBe(15)
    expect(high.tripped).toBe(false)

    const extended = evaluateRevisionFuse({ currentRound: 7, configuredBaseLimit: 5, extensionRounds: 5 })
    expect(extended.effectiveLimit).toBe(10)
    expect(extended.tripped).toBe(false)
  })

  it("distinguishes progressive_polish from p0_stagnation_loop and score_regression_loop", () => {
    const polish = evaluateRevisionFuse({
      currentRound: 5,
      configuredBaseLimit: 8,
      history: [
        { round: 3, p0Passed: true, overallScore: 8.1 },
        { round: 4, p0Passed: true, overallScore: 8.5 },
        { round: 5, p0Passed: true, overallScore: 8.9 },
      ],
    })
    expect(polish.trajectory).toBe("progressive_polish")
    expect(polish.tripped).toBe(false)

    const polishAtCap = evaluateRevisionFuse({
      currentRound: 5,
      configuredBaseLimit: 5,
      history: [
        { round: 3, p0Passed: true, overallScore: 8.1 },
        { round: 4, p0Passed: true, overallScore: 8.5 },
        { round: 5, p0Passed: true, overallScore: 8.9 },
      ],
    })
    expect(polishAtCap.trajectory).toBe("progressive_polish")
    expect(polishAtCap.tripped).toBe(true)

    const stagnant = evaluateRevisionFuse({
      currentRound: 5,
      configuredBaseLimit: 10,
      history: [
        { round: 3, p0Passed: false },
        { round: 4, p0Passed: false },
        { round: 5, p0Passed: false },
      ],
    })
    expect(stagnant.trajectory).toBe("p0_stagnation_loop")
    expect(stagnant.tripped).toBe(true)

    const regression = evaluateRevisionFuse({
      currentRound: 5,
      configuredBaseLimit: 5,
      history: [
        { round: 3, p0Passed: true, overallScore: 8.6 },
        { round: 4, p0Passed: true, overallScore: 8.3 },
        { round: 5, p0Passed: true, overallScore: 8.0 },
      ],
    })
    expect(regression.trajectory).toBe("score_regression_loop")
    expect(regression.tripped).toBe(true)

    const regressionBelowBase = evaluateRevisionFuse({
      currentRound: 3,
      configuredBaseLimit: 8,
      extensionRounds: -2,
      history: [
        { round: 2, p0Passed: true, overallScore: 8.6 },
        { round: 3, p0Passed: true, overallScore: 8.1 },
      ],
    })
    expect(regressionBelowBase.trajectory).toBe("score_regression_loop")
    expect(regressionBelowBase.extensionRounds).toBe(0)
    expect(regressionBelowBase.tripped).toBe(false)

    const stagnantEarly = evaluateRevisionFuse({
      currentRound: 3,
      configuredBaseLimit: 8,
      history: [
        { round: 1, p0Passed: false },
        { round: 2, p0Passed: false },
        { round: 3, p0Passed: false },
      ],
    })
    expect(stagnantEarly.trajectory).toBe("p0_stagnation_loop")
    expect(stagnantEarly.tripped).toBe(false)

    const noScoreFlat = evaluateRevisionFuse({
      currentRound: 2,
      configuredBaseLimit: 5,
      history: [
        { round: 1, p0Passed: true },
        { round: 2, p0Passed: true },
      ],
    })
    expect(noScoreFlat.trajectory).toBe("insufficient_history")
    expect(noScoreFlat.tripped).toBe(false)

    // #207.3：人工放行 +5 轮后（effectiveLimit=10），放行前的历史退步轨迹绝不可在 round 6 立即死锁熔断
    const regressionWithExtension = evaluateRevisionFuse({
      currentRound: 6,
      configuredBaseLimit: 5,
      extensionRounds: 5,
      history: [
        { round: 4, p0Passed: true, overallScore: 8.5 },
        { round: 5, p0Passed: true, overallScore: 7.8 },
      ],
    })
    expect(regressionWithExtension.trajectory).toBe("score_regression_loop")
    expect(regressionWithExtension.effectiveLimit).toBe(10)
    expect(regressionWithExtension.tripped).toBe(false)

    // #207.3：放行 +5 轮后在停滞历史下同样放行新轮次，仅当放行后新增轮次再次形成停滞/退步或到达 effectiveLimit 才熔断
    const stagnationWithExtension = evaluateRevisionFuse({
      currentRound: 6,
      configuredBaseLimit: 5,
      extensionRounds: 5,
      history: [
        { round: 3, p0Passed: false },
        { round: 4, p0Passed: false },
        { round: 5, p0Passed: false },
      ],
    })
    expect(stagnationWithExtension.trajectory).toBe("p0_stagnation_loop")
    expect(stagnationWithExtension.tripped).toBe(false)

    const postExtensionStagnationRetrip = evaluateRevisionFuse({
      currentRound: 8,
      configuredBaseLimit: 5,
      extensionRounds: 5,
      history: [
        { round: 5, p0Passed: false },
        { round: 6, p0Passed: false },
        { round: 7, p0Passed: false },
        { round: 8, p0Passed: false },
      ],
    })
    expect(postExtensionStagnationRetrip.trajectory).toBe("p0_stagnation_loop")
    expect(postExtensionStagnationRetrip.tripped).toBe(true)

    const postExtensionRegressionRetrip = evaluateRevisionFuse({
      currentRound: 7,
      configuredBaseLimit: 5,
      extensionRounds: 5,
      history: [
        { round: 5, p0Passed: true, overallScore: 8.5 },
        { round: 6, p0Passed: true, overallScore: 8.2 },
        { round: 7, p0Passed: true, overallScore: 7.4 },
      ],
    })
    expect(postExtensionRegressionRetrip.trajectory).toBe("score_regression_loop")
    expect(postExtensionRegressionRetrip.tripped).toBe(true)

    const extensionCapReached = evaluateRevisionFuse({
      currentRound: 10,
      configuredBaseLimit: 5,
      extensionRounds: 5,
      history: [
        { round: 4, p0Passed: true, overallScore: 8.5 },
        { round: 5, p0Passed: true, overallScore: 7.8 },
      ],
    })
    expect(extensionCapReached.tripped).toBe(true)

    const flatScores = evaluateRevisionFuse({
      currentRound: 4,
      configuredBaseLimit: 5,
      history: [
        { round: 3, p0Passed: true, overallScore: 8.0 },
        { round: 4, p0Passed: true, overallScore: 8.0 },
      ],
    })
    expect(flatScores.trajectory).toBe("insufficient_history")
    expect(flatScores.tripped).toBe(false)

    const noHistoryDefault = evaluateRevisionFuse({ currentRound: 1 })
    expect(noHistoryDefault.baseLimit).toBe(HARD_FUSE_LIMIT)
    expect(noHistoryDefault.extensionRounds).toBe(0)
    expect(noHistoryDefault.tripped).toBe(false)
  })
})
