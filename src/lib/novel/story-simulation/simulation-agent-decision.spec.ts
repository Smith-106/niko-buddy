import { describe, expect, it } from "vitest"
import {
  MAX_SIMULATION_ROUNDS_PER_NODE,
  resolveSimulationInitContext,
} from "./simulation-agent-decision"
import type { NovelAgent, SimulationInput, StoryFramework } from "./types"

function makeFramework(overrides: Partial<StoryFramework> = {}): StoryFramework {
  return {
    id: "fw-sim-1",
    title: "测试推演框架",
    premise: "雨夜旧屋线索",
    targetWords: 10000,
    sourceChapters: 4,
    simulationMode: "hybrid",
    nodes: [
      {
        index: 0,
        phase: "起",
        title: "初入旧屋",
        coreConflict: "线索与伏击",
        involvedCharacters: ["林渊"],
        goal: "发现匿名信来源",
        causeFromPrev: "开端",
        expectedOutcome: "发现密室",
      },
      {
        index: 1,
        phase: "承",
        title: "密室对峙",
        coreConflict: "信任危机",
        involvedCharacters: ["林渊"],
        goal: "脱困",
        causeFromPrev: "发现密室",
        expectedOutcome: "找到钥匙",
      },
    ],
    createdAt: "2026-09-01T00:00:00.000Z",
    ...overrides,
  }
}

function makeAgent(): NovelAgent {
  return {
    characterId: "char-1",
    name: "林渊",
    profile: "年轻剑客",
    aura: null,
    cognition: null,
    soul: "克制",
    currentGoal: "查明真相",
    emotionalState: "警惕",
    knownFacts: new Set(),
    relationships: new Map(),
    powerLevel: "初境",
    memory: {
      observedEvents: [],
      knownSecrets: new Set(),
      sentiments: new Map(),
      recentDecisions: [],
      rumorCredibility: 0.5,
    },
    knowledgeScope: [],
    personality: ["谨慎"],
    speakingStyle: "克制",
  }
}

function makeInput(overrides: Partial<SimulationInput> = {}): SimulationInput {
  return {
    agents: [makeAgent()],
    framework: makeFramework(),
    mode: "hybrid",
    wordBudget: 10000,
    llmConfig: {
      provider: "openai",
      apiKey: "test-key",
      model: "gpt-4o",
      ollamaUrl: "",
      customEndpoint: "",
      maxContextSize: 128000,
    },
    ...overrides,
  }
}

describe("DISC-007: resolveSimulationInitContext 轮数边界与硬上限", () => {
  it("正常 wordBudget 与 maxRoundsPerNode 保持既有模式系数计算", () => {
    expect(MAX_SIMULATION_ROUNDS_PER_NODE).toBe(20)
    // hybrid (1.2x), maxRoundsPerNode=3 → round(3 * 1.2) = 4
    expect(resolveSimulationInitContext(makeInput({ maxRoundsPerNode: 3, mode: "hybrid" })).maxRounds).toBe(4)
    // free-emergence (1.5x), maxRoundsPerNode=4 → round(4 * 1.5) = 6
    expect(resolveSimulationInitContext(makeInput({ maxRoundsPerNode: 4, mode: "free-emergence" })).maxRounds).toBe(6)
    // event-driven (0.8x), maxRoundsPerNode=1 → max(1, round(0.8)) = 1
    expect(resolveSimulationInitContext(makeInput({ maxRoundsPerNode: 1, mode: "event-driven" })).maxRounds).toBe(1)
  })

  it("超大 maxRoundsPerNode (999999) 与模式放大溢出均钳制至 MAX_SIMULATION_ROUNDS_PER_NODE", () => {
    const huge = resolveSimulationInitContext(makeInput({ maxRoundsPerNode: 999_999, mode: "hybrid" }))
    expect(huge.maxRounds).toBe(MAX_SIMULATION_ROUNDS_PER_NODE)
    expect(Number.isInteger(huge.maxRounds)).toBe(true)

    // 18 * 1.5 = 27 → 应被硬上限钳回 20
    const multipliedOverflow = resolveSimulationInitContext(
      makeInput({ maxRoundsPerNode: 18, mode: "free-emergence" }),
    )
    expect(multipliedOverflow.maxRounds).toBe(MAX_SIMULATION_ROUNDS_PER_NODE)
  })

  it("Infinity / -Infinity / NaN 的 maxRoundsPerNode 归一为 [1, MAX_SIMULATION_ROUNDS_PER_NODE] 有限整数", () => {
    for (const invalid of [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN]) {
      const ctx = resolveSimulationInitContext(makeInput({ maxRoundsPerNode: invalid, wordBudget: 10000, mode: "decision-tree" }))
      expect(Number.isFinite(ctx.maxRounds)).toBe(true)
      expect(Number.isInteger(ctx.maxRounds)).toBe(true)
      expect(ctx.maxRounds).toBeGreaterThanOrEqual(1)
      expect(ctx.maxRounds).toBeLessThanOrEqual(MAX_SIMULATION_ROUNDS_PER_NODE)
      // 回退到 wordBudget=10000 计算的 2 轮 * 1.0
      expect(ctx.maxRounds).toBe(2)
    }
  })

  it("Infinity / NaN / 超大 wordBudget 在未传 maxRoundsPerNode 时同样安全归一", () => {
    const infBudget = resolveSimulationInitContext(makeInput({ wordBudget: Number.POSITIVE_INFINITY, mode: "decision-tree" }))
    expect(infBudget.maxRounds).toBe(3)

    const nanBudget = resolveSimulationInitContext(makeInput({ wordBudget: Number.NaN, mode: "decision-tree" }))
    expect(nanBudget.maxRounds).toBe(3)

    const hugeBudget = resolveSimulationInitContext(makeInput({ wordBudget: 999_999_999, mode: "free-emergence" }))
    expect(hugeBudget.maxRounds).toBe(MAX_SIMULATION_ROUNDS_PER_NODE)
  })

  it("0 / 负数 / 小数 maxRoundsPerNode 及非有限 resume 索引均安全归一", () => {
    expect(resolveSimulationInitContext(makeInput({ maxRoundsPerNode: 0, mode: "decision-tree" })).maxRounds).toBe(1)
    expect(resolveSimulationInitContext(makeInput({ maxRoundsPerNode: -5, mode: "decision-tree" })).maxRounds).toBe(1)
    expect(resolveSimulationInitContext(makeInput({ maxRoundsPerNode: 2.7, mode: "decision-tree" })).maxRounds).toBe(3)

    const resumed = resolveSimulationInitContext(
      makeInput({
        maxRoundsPerNode: 2,
        mode: "decision-tree",
        resume: {
          timelineEvents: [],
          nextNodeIndex: Number.NaN,
          nextRound: Number.POSITIVE_INFINITY,
        },
      }),
    )
    expect(resumed.startNodeIndex).toBe(0)
    expect(resumed.firstNodeStartRound).toBe(0)
  })
})
